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

// =============================================================================
// Preprocessing Functions
// =============================================================================

/**
 * Preprocess basic stats parameters to normalize common input patterns:
 * - tableName → table
 * - col → column
 * - Auto-normalize percentiles from 0-100 to 0-1 format
 * - Replace empty percentiles array with defaults
 */
export function preprocessBasicStatsParams(input: unknown): unknown {
  if (!isRecord(input)) {
    return input;
  }
  const result: Record<string, unknown> = { ...input };
  // Alias: tableName → table
  if (result["tableName"] !== undefined && result["table"] === undefined) {
    result["table"] = result["tableName"];
  }
  // Alias: col → column
  if (result["col"] !== undefined && result["column"] === undefined) {
    result["column"] = result["col"];
  }
  // Alias: filter → where
  if (result["filter"] !== undefined && result["where"] === undefined) {
    result["where"] = result["filter"];
  }
  // Alias: fractions → percentiles
  if (
    result["fractions"] !== undefined &&
    result["percentiles"] === undefined
  ) {
    result["percentiles"] = result["fractions"];
  }
  // Parse schema.table format (embedded schema takes priority)
  if (typeof result["table"] === "string" && result["table"].includes(".")) {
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
      // Empty array → use defaults
      result["percentiles"] = [0.25, 0.5, 0.75];
    } else {
      // Determine format: if ALL values are in 0-1, treat as already normalized
      // If ANY value > 1 (but <= 100), treat as 0-100 format and divide all by 100
      // If ANY value > 100, it's an error (will be caught by refine validation after normalization)
      const pctiles: unknown[] = result["percentiles"].map((p) =>
        coerceStrictNumber(p),
      );
      result["percentiles"] = pctiles;
      const hasValuesInZeroToOne = pctiles.some(
        (p) => typeof p === "number" && p > 0 && p <= 1,
      );
      const hasValuesOver1 = pctiles.some(
        (p) => typeof p === "number" && p > 1,
      );
      const hasValuesOver100 = pctiles.some(
        (p) => typeof p === "number" && p > 100,
      );

      // Detect mixed scales: some values in 0-1 range and some in 1-100 range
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
      // else: already in 0-1 format, no change needed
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
 * - tableName → table
 * - col1/col2 → column1/column2
 */
export function preprocessCorrelationParams(input: unknown): unknown {
  if (!isRecord(input)) {
    return input;
  }
  const result: Record<string, unknown> = { ...input };
  // Alias: tableName → table
  if (result["tableName"] !== undefined && result["table"] === undefined) {
    result["table"] = result["tableName"];
  }
  // Alias: x → column1
  if (result["x"] !== undefined && result["column1"] === undefined) {
    result["column1"] = result["x"];
  }
  // Alias: y → column2
  if (result["y"] !== undefined && result["column2"] === undefined) {
    result["column2"] = result["y"];
  }
  // Alias: col1 → column1
  if (result["col1"] !== undefined && result["column1"] === undefined) {
    result["column1"] = result["col1"];
  }
  // Alias: col2 → column2
  if (result["col2"] !== undefined && result["column2"] === undefined) {
    result["column2"] = result["col2"];
  }
  // Alias: filter → where
  if (result["filter"] !== undefined && result["where"] === undefined) {
    result["where"] = result["filter"];
  }
  // Parse schema.table format (embedded schema takes priority)
  if (typeof result["table"] === "string" && result["table"].includes(".")) {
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
 * - tableName → table
 * - x → xColumn
 * - y → yColumn
 * - column1 → xColumn (for consistency with correlation)
 * - column2 → yColumn (for consistency with correlation)
 */
export function preprocessRegressionParams(input: unknown): unknown {
  if (!isRecord(input)) {
    return input;
  }
  const result: Record<string, unknown> = { ...input };
  // Alias: tableName → table
  if (result["tableName"] !== undefined && result["table"] === undefined) {
    result["table"] = result["tableName"];
  }
  // Alias: x → xColumn
  if (result["x"] !== undefined && result["xColumn"] === undefined) {
    result["xColumn"] = result["x"];
  }
  // Alias: independentColumn → xColumn
  if (
    result["independentColumn"] !== undefined &&
    result["xColumn"] === undefined
  ) {
    result["xColumn"] = result["independentColumn"];
  }
  // Alias: y → yColumn
  if (result["y"] !== undefined && result["yColumn"] === undefined) {
    result["yColumn"] = result["y"];
  }
  // Alias: dependentColumn → yColumn
  if (
    result["dependentColumn"] !== undefined &&
    result["yColumn"] === undefined
  ) {
    result["yColumn"] = result["dependentColumn"];
  }
  // Alias: column1 → xColumn (for consistency with correlation)
  if (result["column1"] !== undefined && result["xColumn"] === undefined) {
    result["xColumn"] = result["column1"];
  }
  // Alias: column2 → yColumn (for consistency with correlation)
  if (result["column2"] !== undefined && result["yColumn"] === undefined) {
    result["yColumn"] = result["column2"];
  }
  // Alias: filter → where
  if (result["filter"] !== undefined && result["where"] === undefined) {
    result["where"] = result["filter"];
  }
  // Parse schema.table format (embedded schema takes priority)
  if (typeof result["table"] === "string" && result["table"].includes(".")) {
    const parsed = parseSchemaTable(
      result["table"],
      asOptionalString(result["schema"]),
    );
    result["table"] = parsed.table;
    result["schema"] = parsed.schema;
  }
  return result;
}
