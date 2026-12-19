/**
 * postgres-mcp - Statistics Advanced Schema Preprocessing
 *
 * Parameter preprocessing for time series, hypothesis tests, distributions, and sampling tools.
 */

import {
  asOptionalString,
  isRecord,
} from "../../../../utils/type-guards.js";
import { coerceStrictNumber } from "../../../../utils/query-helpers.js";
import {
  INTERVAL_SHORTHANDS,
  VALID_INTERVALS,
  parseSchemaTable,
} from "./preprocessing-shared.js";

/**
 * Preprocess time series parameters:
 * - Extract interval unit from PostgreSQL-style intervals ('1 day' → 'day', '2 hours' → 'hour')
 * - Normalize to lowercase
 * - Handle shorthands: daily→day, hourly→hour, weekly→week, monthly→month
 * - Alias: column → valueColumn, time → timeColumn
 * - Alias: tableName → table
 * - Default interval to 'day' if not provided
 */
export function preprocessTimeSeriesParams(input: unknown): unknown {
  if (!isRecord(input)) {
    return input;
  }

  const result: Record<string, unknown> = { ...input };

  // Alias: tableName → table
  if (result["tableName"] !== undefined && result["table"] === undefined) {
    result["table"] = result["tableName"];
  }

  // Alias: column → valueColumn
  if (result["column"] !== undefined && result["valueColumn"] === undefined) {
    result["valueColumn"] = result["column"];
  }

  // Alias: value → valueColumn
  if (result["value"] !== undefined && result["valueColumn"] === undefined) {
    result["valueColumn"] = result["value"];
  }

  // Alias: time → timeColumn
  if (result["time"] !== undefined && result["timeColumn"] === undefined) {
    result["timeColumn"] = result["time"];
  }

  // Alias: bucket → interval
  if (result["bucket"] !== undefined && result["interval"] === undefined) {
    result["interval"] = result["bucket"];
  }

  if (typeof result["interval"] === "string") {
    let interval = result["interval"].toLowerCase().trim();

    // Handle shorthands: daily → day, hourly → hour, etc.
    const shorthand = Object.hasOwn(INTERVAL_SHORTHANDS, interval)
      ? INTERVAL_SHORTHANDS[interval]
      : undefined;
    if (shorthand !== undefined) {
      interval = shorthand;
    }

    // Extract unit from PostgreSQL-style interval: '1 day', '2 hours', etc.
    const match = /^\d+\s*(\w+?)s?$/.exec(interval);
    if (match?.[1] !== undefined) {
      interval = match[1];
    }

    // Handle plural forms: 'days' → 'day', 'hours' → 'hour'
    if (
      interval.endsWith("s") &&
      VALID_INTERVALS.some((unit) => unit === interval.slice(0, -1))
    ) {
      interval = interval.slice(0, -1);
    }

    result["interval"] = interval;
  } else if (result["interval"] === undefined) {
    // Default interval to 'day' if not provided
    result["interval"] = "day";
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

  if (result["limit"] !== undefined) {
    result["limit"] = coerceStrictNumber(result["limit"]);
  }
  if (result["groupLimit"] !== undefined) {
    result["groupLimit"] = coerceStrictNumber(result["groupLimit"]);
  }

  return result;
}

/**
 * Preprocess hypothesis test parameters:
 * - Normalize testType variants: 'ttest', 't-test', 'T_TEST' → 't_test'
 * - Default testType to 't_test' if not provided
 * - Alias: tableName → table, col → column
 */
export function preprocessHypothesisParams(input: unknown): unknown {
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

  if (typeof result["testType"] === "string") {
    const normalized = result["testType"].toLowerCase().trim();

    // t_test variants: t, ttest, t-test, t_test, T_TEST
    if (normalized === "t" || /^t[-_]?test$/.test(normalized)) {
      result["testType"] = "t_test";
    }
    // z_test variants: z, ztest, z-test, z_test, Z_TEST
    else if (normalized === "z" || /^z[-_]?test$/.test(normalized)) {
      result["testType"] = "z_test";
    }
  } else if (result["testType"] === undefined) {
    // Auto-detect: if populationStdDev or sigma provided, default to z_test
    if (
      result["populationStdDev"] !== undefined ||
      result["sigma"] !== undefined
    ) {
      result["testType"] = "z_test";
    } else {
      // Default testType to 't_test' if not provided
      result["testType"] = "t_test";
    }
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

  if (result["hypothesizedMean"] !== undefined) {
    result["hypothesizedMean"] = coerceStrictNumber(result["hypothesizedMean"]);
  }
  if (result["populationStdDev"] !== undefined) {
    result["populationStdDev"] = coerceStrictNumber(result["populationStdDev"]);
  }
  if (result["sigma"] !== undefined) {
    result["sigma"] = coerceStrictNumber(result["sigma"]);
  }
  if (result["mean"] !== undefined) {
    result["mean"] = coerceStrictNumber(result["mean"]);
  }
  if (result["expected"] !== undefined) {
    result["expected"] = coerceStrictNumber(result["expected"]);
  }

  return result;
}

/**
 * Preprocess distribution parameters:
 * - Alias: tableName → table, col → column
 */
export function preprocessDistributionParams(input: unknown): unknown {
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
  // Parse schema.table format (embedded schema takes priority)
  if (typeof result["table"] === "string" && result["table"].includes(".")) {
    const parsed = parseSchemaTable(
      result["table"],
      asOptionalString(result["schema"]),
    );
    result["table"] = parsed.table;
    result["schema"] = parsed.schema;
  }

  if (result["buckets"] !== undefined) {
    result["buckets"] = coerceStrictNumber(result["buckets"]);
  }
  if (result["groupLimit"] !== undefined) {
    result["groupLimit"] = coerceStrictNumber(result["groupLimit"]);
  }

  return result;
}

/**
 * Preprocess sampling parameters:
 * - Alias: tableName → table, columns → select
 */
export function preprocessSamplingParams(input: unknown): unknown {
  if (!isRecord(input)) {
    return input;
  }
  const result: Record<string, unknown> = { ...input };
  // Alias: tableName → table
  if (result["tableName"] !== undefined && result["table"] === undefined) {
    result["table"] = result["tableName"];
  }
  // Alias: columns → select
  if (result["columns"] !== undefined && result["select"] === undefined) {
    result["select"] = result["columns"];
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

  if (result["sampleSize"] !== undefined) {
    result["sampleSize"] = coerceStrictNumber(result["sampleSize"]);
  }
  if (result["percentage"] !== undefined) {
    result["percentage"] = coerceStrictNumber(result["percentage"]);
  }

  return result;
}
