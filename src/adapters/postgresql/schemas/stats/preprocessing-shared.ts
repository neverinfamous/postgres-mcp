/**
 * postgres-mcp - Statistics Schema Preprocessing Shared Helpers
 *
 * Shared schema.table parser and interval constants for stats preprocessing modules.
 */

/**
 * Parse schema.table format from table name.
 * Returns { table, schema } with schema extracted from prefix if present.
 * Embedded schema takes priority over explicit schema parameter.
 */
export function parseSchemaTable(
  table: string,
  explicitSchema?: string,
): { table: string; schema: string } {
  if (table.includes(".")) {
    const parts = table.split(".");
    if (parts.length === 2 && parts[0] && parts[1]) {
      return {
        schema: parts[0],
        table: parts[1],
      };
    }
  }
  return { table, schema: explicitSchema ?? "public" };
}

/**
 * Valid interval units for time series analysis
 */
export const VALID_INTERVALS = [
  "second",
  "minute",
  "hour",
  "day",
  "week",
  "month",
  "year",
] as const;

/**
 * Interval shorthand mappings
 */
export const INTERVAL_SHORTHANDS: Record<string, string> = {
  daily: "day",
  hourly: "hour",
  weekly: "week",
  monthly: "month",
  yearly: "year",
  minutely: "minute",
};
