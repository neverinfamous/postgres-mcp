/**
 * postgres-mcp - PostGIS Spatial Operation Schemas
 *
 * Input validation schemas for buffer, intersection, bounding box, and geocode operations.
 */

import { z } from "zod";
import { isRecord } from "../../../../utils/type-guards.js";
import { preprocessPostgisParams, convertToMeters } from "./utils.js";
import { coerceStrictNumber } from "../../../../utils/query-helpers.js";

const StrictLimitZeroToThousandSchema = z
  .preprocess(
    coerceStrictNumber,
    z
      .number()
      .int("limit must be an integer")
      .min(0, "limit must be between 0 and 1000")
      .max(1000, "limit must be between 0 and 1000")
      .refine(Number.isSafeInteger, "limit must be a safe integer")
      .optional(),
  )
  .optional();

const StrictLimitOneToThousandSchema = z
  .preprocess(
    coerceStrictNumber,
    z
      .number()
      .int("limit must be an integer")
      .min(1, "limit must be between 1 and 1000")
      .max(1000, "limit must be between 1 and 1000")
      .refine(Number.isSafeInteger, "limit must be a safe integer")
      .optional(),
  )
  .optional();

const StrictSridSchema = z
  .preprocess(
    coerceStrictNumber,
    z
      .number()
      .int("SRID must be an integer")
      .min(1, "SRID must be a positive safe integer")
      .refine(Number.isSafeInteger, "SRID must be a positive safe integer")
      .optional(),
  )
  .optional();

// =============================================================================
// pg_buffer
// =============================================================================
export const BufferSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  column: z.string().optional().describe("Geometry column"),
  geom: z.string().optional().describe("Alias for column"),
  geometryColumn: z.string().optional().describe("Alias for column"),
  distance: z
    .preprocess(coerceStrictNumber, z.number().optional())
    .optional()
    .describe("Buffer distance (in meters by default)"),
  meters: z
    .preprocess(coerceStrictNumber, z.number().optional())
    .optional()
    .describe("Alias for distance"),
  radius: z
    .preprocess(coerceStrictNumber, z.number().optional())
    .optional()
    .describe("Alias for distance"),
  unit: z
    .string()
    .optional()
    .describe(
      "Distance unit (meters, kilometers, miles, m, km, mi - default: meters)",
    ),
  simplify: z
    .preprocess(coerceStrictNumber, z.number().optional())
    .optional()
    .describe(
      "Simplification tolerance in meters (default: 10). Higher values = fewer points. Set to 0 to disable.",
    ),
  limit: StrictLimitZeroToThousandSchema.describe(
    "Maximum rows to return (default: 10 to prevent large payloads)",
  ),
  where: z.string().optional(),
});

export const BufferSchema = z
  .preprocess(preprocessPostgisParams, BufferSchemaBase)
  .transform((data) => {
    const rawDistance = data.distance ?? data.meters ?? data.radius ?? 0;
    return {
      table: data.table ?? data.tableName ?? "",
      schema: data.schema,
      column: data.column ?? data.geom ?? data.geometryColumn ?? "",
      distance: convertToMeters(rawDistance, data.unit),
      unit: data.unit,
      simplify:
        data.simplify !== undefined
          ? convertToMeters(data.simplify, data.unit)
          : undefined,
      limit: data.limit,
      where: data.where,
    };
  })
  .refine((data) => data.table !== "", {
    error: "table (or tableName alias) is required",
  })
  .refine((data) => data.column !== "", {
    error: "column (or geom/geometryColumn alias) is required",
  })
  .refine((data) => data.distance !== 0, {
    error: "distance (or radius/meters alias) is required and cannot be zero",
  })
  .refine((data) => data.simplify === undefined || data.simplify >= 0, {
    error:
      "simplify must be a non-negative number if provided (0 to disable)",
  })
  .refine(
    (data) =>
      !data.unit ||
      ["meters", "m", "kilometers", "km", "miles", "mi"].includes(data.unit),
    {
      error:
        "unit must be a valid distance unit (meters, m, kilometers, km, miles, mi)",
    },
  );

// =============================================================================
// pg_intersection
// =============================================================================

/**
 * Preprocess intersection params:
 * - Handles postgis params (table/schema parsing)
 * - Converts geometry objects to JSON strings (for GeoJSON object support)
 */
function preprocessIntersectionParams(input: unknown): unknown {
  // First apply standard postgis preprocessing
  const processed = preprocessPostgisParams(input);

  if (!isRecord(processed)) {
    return processed;
  }

  const result: Record<string, unknown> = { ...processed };

  // Convert geometry object to JSON string if needed
  if (isRecord(result["geometry"])) {
    result["geometry"] = JSON.stringify(result["geometry"]);
  }

  return result;
}

export const IntersectionSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  column: z.string().optional().describe("Geometry column"),
  geom: z.string().optional().describe("Alias for column"),
  geometryColumn: z.string().optional().describe("Alias for column"),
  geometry: z
    .union([z.string(), z.record(z.string(), z.unknown())])
    .optional()
    .describe(
      'GeoJSON or WKT geometry to check intersection (e.g., "POINT(0 0)" or GeoJSON object)',
    ),
  srid: StrictSridSchema.describe(
    "SRID for input geometry (auto-detected from column if not provided)",
  ),
  limit: StrictLimitOneToThousandSchema.describe(
    "Maximum rows to return (default: 10 to prevent large payloads)",
  ),
  select: z.array(z.string()).optional().describe("Columns to select"),
});

export const IntersectionSchema = z
  .preprocess(preprocessIntersectionParams, IntersectionSchemaBase)
  .transform((data) => {
    // Ensure geometry is a string (preprocessor should have converted objects)
    const geometry =
      typeof data.geometry === "object"
        ? JSON.stringify(data.geometry)
        : (data.geometry ?? "");
    return {
      table: data.table ?? data.tableName ?? "",
      schema: data.schema,
      column: data.column ?? data.geom ?? data.geometryColumn ?? "",
      geometry,
      srid: data.srid,
      limit: data.limit,
      select: data.select,
    };
  })
  .refine((data) => data.table !== "", {
    error: "table (or tableName alias) is required",
  })
  .refine((data) => data.column !== "", {
    error: "column (or geom/geometryColumn alias) is required",
  })
  .refine((data) => data.geometry !== "", {
    error:
      "geometry is required (WKT like 'POINT(0 0)' or GeoJSON string/object)",
  });

// =============================================================================
// pg_bounding_box
// =============================================================================
export const BoundingBoxSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  column: z.string().optional().describe("Geometry column"),
  geom: z.string().optional().describe("Alias for column"),
  geometryColumn: z.string().optional().describe("Alias for column"),
  minLng: z
    .preprocess(coerceStrictNumber, z.number().optional())
    .optional()
    .describe("Minimum longitude"),
  minLat: z
    .preprocess(coerceStrictNumber, z.number().optional())
    .optional()
    .describe("Minimum latitude"),
  maxLng: z
    .preprocess(coerceStrictNumber, z.number().optional())
    .optional()
    .describe("Maximum longitude"),
  maxLat: z
    .preprocess(coerceStrictNumber, z.number().optional())
    .optional()
    .describe("Maximum latitude"),
  limit: StrictLimitOneToThousandSchema.describe(
    "Maximum rows to return (default: 10 to prevent large payloads)",
  ),
  select: z.array(z.string()).optional().describe("Columns to select"),
});

export const BoundingBoxSchema = z
  .preprocess(preprocessPostgisParams, BoundingBoxSchemaBase)
  .transform((data) => ({
    table: data.table ?? data.tableName ?? "",
    schema: data.schema,
    column: data.column ?? data.geom ?? data.geometryColumn ?? "",
    minLng: data.minLng,
    minLat: data.minLat,
    maxLng: data.maxLng,
    maxLat: data.maxLat,
    limit: data.limit,
    select: data.select,
  }))
  .refine((data) => data.table !== "", {
    error: "table (or tableName alias) is required",
  })
  .refine((data) => data.column !== "", {
    error: "column (or geom/geometryColumn alias) is required",
  })
  .refine((data) => data.minLng !== undefined, {
    error: "minLng is required",
  })
  .refine((data) => data.minLat !== undefined, {
    error: "minLat is required",
  })
  .refine((data) => data.maxLng !== undefined, {
    error: "maxLng is required",
  })
  .refine((data) => data.maxLat !== undefined, {
    error: "maxLat is required",
  });

// =============================================================================
// pg_geocode
// =============================================================================
export const GeocodeSchemaBase = z.object({
  lat: z
    .preprocess(coerceStrictNumber, z.number().optional())
    .optional()
    .describe("Latitude (-90 to 90)"),
  latitude: z
    .preprocess(coerceStrictNumber, z.number().optional())
    .optional()
    .describe("Alias for lat"),
  lng: z
    .preprocess(coerceStrictNumber, z.number().optional())
    .optional()
    .describe("Longitude (-180 to 180)"),
  lon: z
    .preprocess(coerceStrictNumber, z.number().optional())
    .optional()
    .describe("Alias for lng"),
  longitude: z
    .preprocess(coerceStrictNumber, z.number().optional())
    .optional()
    .describe("Alias for lng"),
  srid: StrictSridSchema.describe(
    "Spatial Reference ID for output geometry (default: 4326)",
  ),
});

/**
 * Preprocess geocode point to support aliases
 */
function preprocessGeocodeParams(input: unknown): unknown {
  if (!isRecord(input)) {
    return input;
  }
  const result: Record<string, unknown> = { ...input };

  if (result["latitude"] !== undefined && result["lat"] === undefined) {
    result["lat"] = result["latitude"];
  }
  if (
    (result["lon"] !== undefined || result["longitude"] !== undefined) &&
    result["lng"] === undefined
  ) {
    result["lng"] = result["lon"] ?? result["longitude"];
  }

  return result;
}

export const GeocodeSchema = z
  .preprocess(preprocessGeocodeParams, GeocodeSchemaBase)
  .transform((data) => ({
    lat: data.lat ?? data.latitude,
    lng: data.lng ?? data.lon ?? data.longitude,
    srid: data.srid,
  }))
  .refine((data) => data.lat !== undefined, {
    error: "lat (or latitude alias) is required",
  })
  .refine((data) => data.lng !== undefined, {
    error: "lng (or lon/longitude alias) is required",
  })
  .refine(
    (data) => data.lat === undefined || (data.lat >= -90 && data.lat <= 90),
    {
      error: "lat must be between -90 and 90 degrees",
    },
  )
  .refine(
    (data) => data.lng === undefined || (data.lng >= -180 && data.lng <= 180),
    {
      error: "lng must be between -180 and 180 degrees",
    },
  )
  .refine(
    (data) =>
      data.srid === undefined || (Number.isInteger(data.srid) && data.srid > 0),
    {
      error: "srid must be a positive integer",
    },
  );
