/**
 * postgres-mcp - PostGIS Schema Utilities
 *
 * Preprocessing, coordinate validation, and unit conversion helpers
 * for geospatial operations.
 */

import { z } from "zod";
import { isRecord } from "../../../../utils/type-guards.js";
import { coerceStrictNumber } from "../../../../utils/query-helpers.js";
import { ValidationError } from "../../../../types/errors.js";

/**
 * Preprocess PostGIS parameters:
 * - Alias: tableName -> table
 * - Parse schema.table format
 * - Fold flat coordinate aliases (lat/latitude/y, lng/lon/longitude/x) into `point` and delete those top-level keys when `point` is missing or empty
 * Exported for use in tool files with inline schemas.
 */
export function preprocessPostgisParams(input: unknown): unknown {
  if (!isRecord(input)) {
    return input;
  }
  const result: Record<string, unknown> = { ...input };

  // Alias: tableName -> table
  if (result["tableName"] !== undefined && result["table"] === undefined) {
    result["table"] = result["tableName"];
  }

  // Parse schema.table format
  if (
    typeof result["table"] === "string" &&
    result["table"].includes(".") &&
    result["schema"] === undefined
  ) {
    const parts = result["table"].split(".");
    if (parts.length === 2 && parts[0] !== "" && parts[1] !== "") {
      result["schema"] = parts[0];
      result["table"] = parts[1];
    }
  }

  // Assemble flat lat/lng into point object for code mode compatibility
  // Supports the same aliases as preprocessPoint: lat/latitude/y, lng/lon/longitude/x
  if (
    result["point"] === undefined ||
    (typeof result["point"] === "object" &&
      result["point"] !== null &&
      Object.keys(result["point"]).length === 0)
  ) {
    const lat = result["lat"] ?? result["latitude"] ?? result["y"];
    const lng =
      result["lng"] ?? result["lon"] ?? result["longitude"] ?? result["x"];
    if (lat !== undefined || lng !== undefined) {
      result["point"] = { lat, lng };
      // Clean up flat keys to prevent schema noise
      delete result["lat"];
      delete result["latitude"];
      delete result["y"];
      delete result["lng"];
      delete result["lon"];
      delete result["longitude"];
      delete result["x"];
    }
  }

  return result;
}

/**
 * Preprocess point object to support aliases:
 * - lon/longitude -> lng
 * - latitude -> lat
 * - x/y -> lng/lat
 *
 * Also validates coordinate bounds when validateBounds is true (default).
 * Throws ValidationError (PostgresMcpError subclass) when coordinate bounds fail.
 */
export function preprocessPoint(
  point: unknown,
  validateBounds = true,
): { lat: number; lng: number } | undefined {
  if (!isRecord(point)) {
    return undefined;
  }

  // Resolve lat/lng aliases via coerceStrictNumber to reject hex/exponent strings
  const rawLat = coerceStrictNumber(
    point["lat"] ?? point["latitude"] ?? point["y"],
  );
  const rawLng = coerceStrictNumber(
    point["lng"] ?? point["lon"] ?? point["longitude"] ?? point["x"],
  );
  const lat =
    typeof rawLat === "number" && Number.isFinite(rawLat) ? rawLat : null;
  const lng =
    typeof rawLng === "number" && Number.isFinite(rawLng) ? rawLng : null;

  if (lat !== null && lng !== null) {
    // Validate coordinate bounds for consistency with pg_geocode
    if (validateBounds) {
      if (lat < -90 || lat > 90) {
        throw new ValidationError(
          `Invalid latitude ${String(lat)}: must be between -90 and 90 degrees`,
        );
      }
      if (lng < -180 || lng > 180) {
        throw new ValidationError(
          `Invalid longitude ${String(lng)}: must be between -180 and 180 degrees`,
        );
      }
    }
    return { lat, lng };
  }
  return undefined;
}

/**
 * Convert distance to meters based on unit
 */
export function convertToMeters(distance: number, unit?: string): number {
  if (distance < 0) {
    return distance; // Let validation catch negatives
  }
  if (unit === undefined || unit === "meters" || unit === "m") {
    return distance;
  }
  const u = unit.toLowerCase();
  if (u === "kilometers" || u === "km") {
    return distance * 1000;
  }
  if (u === "miles" || u === "mi") {
    return distance * 1609.344;
  }
  // Default to meters for unknown units
  return distance;
}

// =============================================================================
// Point schema (reused across multiple tools)
// =============================================================================
const OptionalCoordInput = z.union([z.number(), z.string()]).optional();

const StrictCoordSchema = z
  .preprocess(coerceStrictNumber, z.number().optional())
  .optional();

/**
 * MCP-visible point schema without `z.preprocess`, preserving JSON Schema types
 * in `tools/list` and allowing invalid values through to handler-level error formatting.
 */
export const PointSchemaBase = z.object({
  lat: OptionalCoordInput,
  latitude: OptionalCoordInput,
  y: OptionalCoordInput,
  lng: OptionalCoordInput,
  lon: OptionalCoordInput,
  longitude: OptionalCoordInput,
  x: OptionalCoordInput,
});

export const PointSchemaStrict = z.object({
  lat: StrictCoordSchema,
  latitude: StrictCoordSchema,
  y: StrictCoordSchema,
  lng: StrictCoordSchema,
  lon: StrictCoordSchema,
  longitude: StrictCoordSchema,
  x: StrictCoordSchema,
});
