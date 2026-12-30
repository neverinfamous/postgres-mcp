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

function normalizeTimeSeriesInterval(raw: string): string {
  let interval = raw.toLowerCase().trim();
  const shorthand = Object.hasOwn(INTERVAL_SHORTHANDS, interval)
    ? INTERVAL_SHORTHANDS[interval]
    : undefined;
  if (shorthand !== undefined) {
    interval = shorthand;
  }
  const match = /^\d+\s*([a-z]+?)s?$/.exec(interval);
  if (match?.[1] !== undefined) {
    interval = match[1];
  }
  if (
    interval.endsWith("s") &&
    VALID_INTERVALS.some((unit) => unit === interval.slice(0, -1))
  ) {
    interval = interval.slice(0, -1);
  }
  return interval;
}

/**
 * Preprocess time series parameters:
 * - Extract interval unit from PostgreSQL-style intervals ('1 day' → 'day', '2 hours' → 'hour')
 * - Normalize to lowercase
 * - Handle shorthands: daily→day, hourly→hour, weekly→week, monthly→month, yearly→year, minutely→minute
 * - Aliases: column/value → valueColumn, time → timeColumn, bucket → interval, filter → where, tableName → table
 * - Strict numeric coercion for limit/groupLimit
 * - Default interval to 'day' if not provided
 */
export function preprocessTimeSeriesParams(input: unknown): unknown {
  if (!isRecord(input)) {
    return input;
  }

  const result: Record<string, unknown> = { ...input };

  if (result["tableName"] !== undefined && result["table"] === undefined) {
    result["table"] = result["tableName"];
  }

  if (result["column"] !== undefined && result["valueColumn"] === undefined) {
    result["valueColumn"] = result["column"];
  }

  if (result["value"] !== undefined && result["valueColumn"] === undefined) {
    result["valueColumn"] = result["value"];
  }

  if (result["time"] !== undefined && result["timeColumn"] === undefined) {
    result["timeColumn"] = result["time"];
  }

  if (result["bucket"] !== undefined && result["interval"] === undefined) {
    result["interval"] = result["bucket"];
  }

  if (typeof result["interval"] === "string") {
    result["interval"] = normalizeTimeSeriesInterval(result["interval"]);
  } else if (result["interval"] === undefined) {
    result["interval"] = "day";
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
 * - Default testType to 'z_test' when populationStdDev/sigma is provided, else 't_test'
 * - Aliases: tableName → table, col → column, test → testType, filter → where (with schema.table parsing and pre-detection numeric coercion)
 */
export function preprocessHypothesisParams(input: unknown): unknown {
  if (!isRecord(input)) {
    return input;
  }

  const result: Record<string, unknown> = { ...input };

  if (result["tableName"] !== undefined && result["table"] === undefined) {
    result["table"] = result["tableName"];
  }

  if (result["col"] !== undefined && result["column"] === undefined) {
    result["column"] = result["col"];
  }

  if (result["test"] !== undefined && result["testType"] === undefined) {
    result["testType"] = result["test"];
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

  // [INVARIANT]: Coerce numeric fields BEFORE auto-detecting testType from populationStdDev/sigma
  // so blank strings/nulls normalize to undefined instead of falsely selecting z_test.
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
  if (result["limit"] !== undefined) {
    result["limit"] = coerceStrictNumber(result["limit"]);
  }

  if (typeof result["testType"] === "string") {
    const normalized = result["testType"].toLowerCase().trim();

    if (normalized === "t" || /^t[-_]?test$/.test(normalized)) {
      result["testType"] = "t_test";
    }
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
      result["testType"] = "t_test";
    }
  }

  return result;
}

/**
 * Preprocess distribution parameters:
 * - Aliases: tableName → table, col → column, filter → where (with schema.table parsing and strict numeric coercion for buckets/groupLimit)
 */
export function preprocessDistributionParams(input: unknown): unknown {
  if (!isRecord(input)) {
    return input;
  }
  const result: Record<string, unknown> = { ...input };
  if (result["tableName"] !== undefined && result["table"] === undefined) {
    result["table"] = result["tableName"];
  }
  if (result["col"] !== undefined && result["column"] === undefined) {
    result["column"] = result["col"];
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
 * - Aliases: tableName → table, columns → select, filter → where (with schema.table parsing and strict numeric coercion for sampleSize/percentage)
 */
export function preprocessSamplingParams(input: unknown): unknown {
  if (!isRecord(input)) {
    return input;
  }
  const result: Record<string, unknown> = { ...input };
  if (result["tableName"] !== undefined && result["table"] === undefined) {
    result["table"] = result["tableName"];
  }
  if (result["columns"] !== undefined && result["select"] === undefined) {
    result["select"] = result["columns"];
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

  if (result["sampleSize"] !== undefined) {
    result["sampleSize"] = coerceStrictNumber(result["sampleSize"]);
  }
  if (result["percentage"] !== undefined) {
    result["percentage"] = coerceStrictNumber(result["percentage"]);
  }

  return result;
}
