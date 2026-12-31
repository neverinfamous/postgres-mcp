/**
 * postgres-mcp - Statistics Schema Preprocessing
 *
 * Parameter preprocessing / alias normalization functions for stats tools.
 * Handles tableName→table, col→column, schema.table parsing, percentile normalization, etc.
 */

import {
  asOptionalString,
  isRecord,
} from "../../../../utils/type-guards.js";
import { coerceStrictNumber } from "../../../../utils/query-helpers.js";
import { parseSchemaTable } from "./preprocessing-shared.js";

export {
  INTERVAL_SHORTHANDS,
  VALID_INTERVALS,
  parseSchemaTable,
} from "./preprocessing-shared.js";
export * from "./preprocessing-advanced.js";

/**
 * Preprocess basic stats parameters to normalize common input patterns:
 * - tableName → table, col → column, filter → where, fractions → percentiles
 * - Parse schema.table format (preserves conflicting explicit schema so validation fails closed)
 * - Auto-normalize percentiles from 0-100 to 0-1 format; replace empty array with defaults
 * - Strictly coerce numeric n, limit, and maxOutliers parameters
 */
export function preprocessBasicStatsParams(input: unknown): unknown {
  if (!isRecord(input)) {
    return input;
  }
  const result: Record<string, unknown> = { ...input };
  // [INVARIANT]: Strip caller-supplied _percentileScaleWarning so callers cannot forge the internal scale warning.
  delete result["_percentileScaleWarning"];
  if (result["tableName"] !== undefined && result["table"] === undefined) {
    result["table"] = result["tableName"];
  }
  if (result["col"] !== undefined && result["column"] === undefined) {
    result["column"] = result["col"];
  }
  if (result["filter"] !== undefined && result["where"] === undefined) {
    result["where"] = result["filter"];
  }
  if (
    result["fractions"] !== undefined &&
    result["percentiles"] === undefined
  ) {
    result["percentiles"] = result["fractions"];
  }
  // Parse schema.table format (preserves conflicting explicit schema so validation fails closed)
  if (
    typeof result["table"] === "string" &&
    result["table"].includes(".") &&
    (result["schema"] === undefined || typeof result["schema"] === "string")
  ) {
    const parsed = parseSchemaTable(
      result["table"],
      asOptionalString(result["schema"]),
    );
    result["table"] = parsed.table;
    result["schema"] = parsed.schema;
  }
  // Handle percentiles: normalize 0-100 to 0-1 and replace empty array
  if (Array.isArray(result["percentiles"])) {
    if (result["percentiles"].length === 0) {
      result["percentiles"] = [0.25, 0.5, 0.75];
    } else if (result["percentiles"].length <= 100) {
      // Determine format: if ALL values are in 0-1, treat as already normalized
      // If ANY value > 1 (but <= 100), treat as 0-100 format and divide all by 100
      // If ANY value > 100, normalization is skipped so refine validation reports the error
      const pctiles: unknown[] = result["percentiles"].map((p) =>
        coerceStrictNumber(p),
      );
      result["percentiles"] = pctiles;
      const hasValuesInZeroToOne = pctiles.some(
        (p) => typeof p === "number" && p > 0 && p < 1,
      );
      const hasValuesOver1 = pctiles.some(
        (p) => typeof p === "number" && p > 1,
      );
      const hasValuesOver100 = pctiles.some(
        (p) => typeof p === "number" && p > 100,
      );

      // Detect mixed scales: some fractional values in (0, 1) and some values > 1 (1 is valid on 0-100)
      // This produces unexpected keys (e.g., [0.1, 50] → p0, p50 not p10, p50)
      if (hasValuesInZeroToOne && hasValuesOver1 && !hasValuesOver100) {
        result["_percentileScaleWarning"] =
          "Mixed percentile scales detected: some values appear to be in 0-1 format while others are in 0-100 format. " +
          "When max > 1, all values are treated as 0-100 scale. For example, [0.1, 50] produces p0 and p50, not p10 and p50. " +
          "Use consistent scale (all 0-1 or all 0-100) for expected results.";
      }

      if (hasValuesOver100) {
        // Leave as-is - will fail validation with clear error
      } else if (hasValuesOver1) {
        // Normalize 0-100 format to 0-1
        result["percentiles"] = pctiles.map((p) =>
          typeof p === "number" ? p / 100 : p,
        );
      }
    }
  }
  // Handle advanced stats parameters with strict coercion
  if (result["n"] !== undefined) {
    result["n"] = coerceStrictNumber(result["n"]);
  }
  if (result["limit"] !== undefined) {
    result["limit"] = coerceStrictNumber(result["limit"]);
  }
  if (result["maxOutliers"] !== undefined) {
    result["maxOutliers"] = coerceStrictNumber(result["maxOutliers"]);
  }

  return result;
}

/**
 * Preprocess correlation parameters:
 * - tableName → table, x/col1 → column1, y/col2 → column2, filter → where
 * - Parse schema.table format (preserves conflicting explicit schema so validation fails closed)
 */
export function preprocessCorrelationParams(input: unknown): unknown {
  if (!isRecord(input)) {
    return input;
  }
  const result: Record<string, unknown> = { ...input };
  // [INVARIANT]: Strip caller-supplied _percentileScaleWarning (prevents spoofing on non-percentile schemas).
  delete result["_percentileScaleWarning"];
  if (result["tableName"] !== undefined && result["table"] === undefined) {
    result["table"] = result["tableName"];
  }
  if (result["x"] !== undefined && result["column1"] === undefined) {
    result["column1"] = result["x"];
  }
  if (result["y"] !== undefined && result["column2"] === undefined) {
    result["column2"] = result["y"];
  }
  if (result["col1"] !== undefined && result["column1"] === undefined) {
    result["column1"] = result["col1"];
  }
  if (result["col2"] !== undefined && result["column2"] === undefined) {
    result["column2"] = result["col2"];
  }
  if (result["filter"] !== undefined && result["where"] === undefined) {
    result["where"] = result["filter"];
  }
  // Parse schema.table format (preserves conflicting explicit schema so validation fails closed)
  if (
    typeof result["table"] === "string" &&
    result["table"].includes(".") &&
    (result["schema"] === undefined || typeof result["schema"] === "string")
  ) {
    const parsed = parseSchemaTable(
      result["table"],
      asOptionalString(result["schema"]),
    );
    result["table"] = parsed.table;
    result["schema"] = parsed.schema;
  }
  return result;
}

/**
 * Preprocess regression parameters:
 * - tableName → table, filter → where, parse schema.table format
 * - x/column1/independentColumn → xColumn
 * - y/column2/dependentColumn → yColumn
 */
export function preprocessRegressionParams(input: unknown): unknown {
  if (!isRecord(input)) {
    return input;
  }
  const result: Record<string, unknown> = { ...input };
  // [INVARIANT]: Strip caller-supplied _percentileScaleWarning (prevents spoofing on non-percentile schemas).
  delete result["_percentileScaleWarning"];
  if (result["tableName"] !== undefined && result["table"] === undefined) {
    result["table"] = result["tableName"];
  }
  if (result["x"] !== undefined && result["xColumn"] === undefined) {
    result["xColumn"] = result["x"];
  }
  if (
    result["independentColumn"] !== undefined &&
    result["xColumn"] === undefined
  ) {
    result["xColumn"] = result["independentColumn"];
  }
  if (result["y"] !== undefined && result["yColumn"] === undefined) {
    result["yColumn"] = result["y"];
  }
  if (
    result["dependentColumn"] !== undefined &&
    result["yColumn"] === undefined
  ) {
    result["yColumn"] = result["dependentColumn"];
  }
  if (result["column1"] !== undefined && result["xColumn"] === undefined) {
    result["xColumn"] = result["column1"];
  }
  if (result["column2"] !== undefined && result["yColumn"] === undefined) {
    result["yColumn"] = result["column2"];
  }
  if (result["filter"] !== undefined && result["where"] === undefined) {
    result["where"] = result["filter"];
  }
  // Parse schema.table format (preserves conflicting explicit schema so validation fails closed)
  if (
    typeof result["table"] === "string" &&
    result["table"].includes(".") &&
    (result["schema"] === undefined || typeof result["schema"] === "string")
  ) {
    const parsed = parseSchemaTable(
      result["table"],
      asOptionalString(result["schema"]),
    );
    result["table"] = parsed.table;
    result["schema"] = parsed.schema;
  }
  return result;
}
