/**
 * postgres-mcp - Statistics Schema Preprocessing Shared Helpers
 *
 * Shared schema.table parser and interval constants for stats preprocessing modules.
 */

/**
 * Parse schema.table format from table name.
 * Returns { table, schema } with schema extracted from prefix if present.
 * Preserves conflicting schema.table when explicitSchema differs so downstream
 * validation fails closed instead of silently querying the wrong schema.
 */
export function parseSchemaTable(
  table: string,
  explicitSchema?: string,
): { table: string; schema: string } {
  const normalizedExplicit =
    explicitSchema !== undefined && explicitSchema.trim() !== ""
      ? explicitSchema
      : undefined;
  if (table.includes(".")) {
    const parts = table.split(".");
    if (parts.length === 2 && parts[0] && parts[1]) {
      if (normalizedExplicit !== undefined && normalizedExplicit !== parts[0]) {
        return { schema: normalizedExplicit, table };
      }
      return {
        schema: parts[0],
        table: parts[1],
      };
    }
  }
  return { table, schema: normalizedExplicit ?? "public" };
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
