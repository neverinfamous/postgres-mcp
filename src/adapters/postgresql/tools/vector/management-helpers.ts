/**
 * PostgreSQL pgvector - Dimension Reduction Helpers
 *
 * Pure seeded Rademacher random-projection and CSPRNG row-ID fencing helpers for pg_vector_dimension_reduce.
 */

import { ValidationError } from "../../../../types/index.js";
import {
  createResponseFenceNonce,
  fenceUntrustedContent,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";
import { parseVector, truncateVector } from "./data.js";

/**
 * Project a vector into a lower dimension using a deterministic seeded
 * Rademacher random projection (Mulberry32-style PRNG).
 */
export function reduceVectorProjection(
  vector: number[],
  targetDim: number,
  seed: number,
): number[] {
  const originalDim = vector.length;
  if (originalDim * targetDim > 10_000_000) {
    throw new ValidationError(
      "Projection size (originalDimensions * targetDimensions) exceeds maximum allowed work (10,000,000)",
    );
  }
  const reduced: number[] = [];
  const scaleFactor = Math.sqrt(originalDim / targetDim);
  let state = seed | 0;
  const nextSign = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) >= 0x80000000 ? 1 : -1;
  };
  for (let i = 0; i < targetDim; i++) {
    let sum = 0;
    for (let j = 0; j < originalDim; j++) {
      sum += (vector[j] ?? 0) * nextSign();
    }
    reduced.push(sum / scaleFactor);
  }
  return reduced;
}

/**
 * Parse table rows containing PostgreSQL vector text (including scientific
 * notation such as `1e+05` or `1E-05`) and reduce each vector's dimensions.
 */
export function buildReducedTableRows(
  rows: Record<string, unknown>[],
  targetDim: number,
  seed: number,
  shouldSummarize: boolean,
): {
  reducedRows: {
    id: unknown;
    original_dimensions: number;
    preview: number[] | null;
    dimensions: number;
    truncated: boolean;
  }[];
  originalDim: number;
} {
  const reducedRows: {
    id: unknown;
    original_dimensions: number;
    preview: number[] | null;
    dimensions: number;
    truncated: boolean;
  }[] = [];
  let originalDim = 0;
  let totalWork = 0;

  for (const row of rows) {
    const parsed = parseVector(row["vector_text"]);
    if (
      parsed === null ||
      parsed.length === 0 ||
      parsed.some((n) => !Number.isFinite(n))
    ) {
      continue;
    }
    const vector = parsed;
    if (originalDim === 0) originalDim = vector.length;
    if (targetDim >= vector.length) continue;
    totalWork += vector.length * targetDim;
    if (totalWork > 10_000_000) {
      throw new ValidationError(
        "Aggregate projection work (rows * originalDimensions * targetDimensions) exceeds maximum allowed work (10,000,000)",
      );
    }

    const reducedVector = reduceVectorProjection(vector, targetDim, seed);
    const outputObj = shouldSummarize
      ? truncateVector(reducedVector)
      : {
          preview: reducedVector,
          dimensions: reducedVector.length,
          truncated: false,
        };
    reducedRows.push({
      id: row["id"],
      original_dimensions: vector.length,
      ...outputObj,
    });
  }
  return { reducedRows, originalDim };
}

/**
 * [INVARIANT]: Safe scalar primitives (`null`, `undefined`, `number`, `boolean`,
 * `bigint`) return `undefined` so callers pass them through unfenced.
 * [BOUNDARY]: `Uint8Array` values are capped at a 64-byte hex preview; objects/arrays
 * fall back to `"[unserializable]"` if JSON serialization fails or returns `undefined`.
 */
function serializeUntrustedRowId(id: unknown): string | undefined {
  if (
    id === null ||
    id === undefined ||
    typeof id === "number" ||
    typeof id === "boolean" ||
    typeof id === "bigint"
  ) {
    return undefined;
  }
  if (typeof id === "string") return id;
  if (id instanceof Uint8Array) {
    const slice = id.subarray(0, 64);
    const hex = Buffer.from(
      slice.buffer,
      slice.byteOffset,
      slice.byteLength,
    ).toString("hex");
    return id.byteLength > 64
      ? `[bytes:${String(id.byteLength)}] ${hex}...`
      : hex;
  }
  if (id instanceof Date) {
    return Number.isNaN(id.getTime()) ? "Invalid Date" : id.toISOString();
  }
  try {
    return JSON.stringify(id) ?? "[unserializable]";
  } catch {
    return "[unserializable]";
  }
}

/**
 * [INTENT]: Fence string and non-primitive `idColumn` values returned by table-mode dimension
 * reduction using one shared per-response 128-bit nonce across all rows.
 * [BOUNDARY]: Raw serialized text is sliced to 8192 chars before `sanitizeLogText`,
 * then truncated to 1024 chars inside `fenceUntrustedContent`.
 */
export function fenceReducedRowIds(
  rows: Record<string, unknown>[],
): Record<string, unknown>[] {
  const nonce = createResponseFenceNonce();
  return rows.map((row) => {
    const { id } = row;
    const rawText = serializeUntrustedRowId(id);
    if (rawText === undefined) return row;
    return {
      ...row,
      id: fenceUntrustedContent(
        sanitizeLogText(rawText.slice(0, 8192)),
        1024,
        nonce,
      ),
    };
  });
}
