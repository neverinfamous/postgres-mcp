/**
 * postgres-mcp - PostGIS Tool Schemas
 *
 * Input validation schemas for geospatial operations.
 * Supports parameter smoothing: tableName -> table, point property aliases
 *
 * Pattern: Export Base schemas for MCP visibility + Transformed schemas for handler validation.
 */

import { z } from "zod";

import {
  preprocessPostgisParams,
  preprocessPoint,
  convertToMeters,
  PointSchemaBase,
  PointSchemaStrict,
} from "./utils.js";
import { coerceStrictNumber } from "../../../../utils/query-helpers.js";

const OptionalNumInput = z.union([z.number(), z.string()]).optional();
const StrictFiniteNumSchema = z
  .preprocess(coerceStrictNumber, z.number().optional())
  .optional();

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

// =============================================================================
// pg_geometry_column
// =============================================================================
export const GeometryColumnSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Column name for the geometry"),
  geom: z.string().optional().describe("Alias for column"),
  geometryColumn: z.string().optional().describe("Alias for column"),
  srid: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Spatial Reference ID (default: 4326 for WGS84)"),
  type: z
    .string()
    .optional()
    .describe(
      "Allowed values: POINT, LINESTRING, POLYGON, MULTIPOINT, MULTILINESTRING, MULTIPOLYGON, GEOMETRY",
    ),
  schema: z.string().optional(),
  ifNotExists: z
    .boolean()
    .optional()
    .describe(
      "Skip if column already exists (returns { alreadyExists: true })",
    ),
});

export const GeometryColumnSchema = z
  .preprocess(
    preprocessPostgisParams,
    GeometryColumnSchemaBase.extend({
      srid: z
        .preprocess(
          coerceStrictNumber,
          z
            .number()
            .int("SRID must be an integer")
            .min(1, "SRID must be a positive safe integer")
            .refine(Number.isSafeInteger, "SRID must be a positive safe integer")
            .optional(),
        )
        .optional(),
    }),
  )
  .transform((data) => ({
    table: data.table ?? data.tableName ?? "",
    column: data.column ?? data.geom ?? data.geometryColumn ?? "",
    srid: data.srid,
    type: data.type,
    schema: data.schema,
    ifNotExists: data.ifNotExists,
  }))
  .refine((data) => data.table !== "", {
    error: "table (or tableName alias) is required",
  })
  .refine((data) => data.column !== "", {
    error: "column (or geom/geometryColumn alias) is required",
  })
  .refine(
    (data) => {
      if (!data.type) return true;
      const t = data.type.toUpperCase();
      return [
        "POINT",
        "LINESTRING",
        "POLYGON",
        "MULTIPOINT",
        "MULTILINESTRING",
        "MULTIPOLYGON",
        "GEOMETRY",
      ].includes(t);
    },
    { error: "type must be a valid geometry type" },
  );

// =============================================================================
// pg_distance (GeometryDistance)
// =============================================================================
export const GeometryDistanceSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Geometry column"),
  geom: z.string().optional().describe("Alias for column"),
  geometry: z.string().optional().describe("Alias for column"),
  geometryColumn: z.string().optional().describe("Alias for column"),
  point: PointSchemaBase.optional().describe(
    "Reference point (supports lat/lng, latitude/longitude, or x/y)",
  ),
  lat: OptionalNumInput.describe("Latitude (-90 to 90)"),
  latitude: OptionalNumInput.describe("Alias for lat"),
  lng: OptionalNumInput.describe("Longitude (-180 to 180)"),
  lon: OptionalNumInput.describe("Alias for lng"),
  longitude: OptionalNumInput.describe("Alias for lng"),
  x: OptionalNumInput.describe("X coordinate"),
  y: OptionalNumInput.describe("Y coordinate"),
  limit: OptionalNumInput.describe("Max results"),
  maxDistance: OptionalNumInput.describe("Max distance (in meters by default)"),
  radius: OptionalNumInput.describe("Alias for maxDistance"),
  distance: OptionalNumInput.describe("Alias for maxDistance"),
  unit: z
    .string()
    .optional()
    .describe(
      "Distance unit (meters, kilometers, miles, m, km, mi - default: meters)",
    ),
  schema: z.string().optional().describe("Schema name (default: public)"),
});

export const GeometryDistanceSchema = z
  .preprocess(
    preprocessPostgisParams,
    GeometryDistanceSchemaBase.extend({
      point: PointSchemaStrict.optional(),
      lat: StrictFiniteNumSchema,
      latitude: StrictFiniteNumSchema,
      lng: StrictFiniteNumSchema,
      lon: StrictFiniteNumSchema,
      longitude: StrictFiniteNumSchema,
      x: StrictFiniteNumSchema,
      y: StrictFiniteNumSchema,
      limit: StrictLimitOneToThousandSchema,
      maxDistance: StrictFiniteNumSchema,
      radius: StrictFiniteNumSchema,
      distance: StrictFiniteNumSchema,
    }),
  )
  .transform((data) => {
    let point = preprocessPoint(data.point, false);
    if (!point) {
      const lat = data.lat ?? data.latitude ?? data.y;
      const lng = data.lng ?? data.lon ?? data.longitude ?? data.x;
      if (lat !== undefined && lng !== undefined) {
        point = { lat, lng };
      }
    }
    const rawDistance = data.maxDistance ?? data.radius ?? data.distance;
    return {
      table: data.table ?? data.tableName ?? "",
      column:
        data.column ?? data.geom ?? data.geometry ?? data.geometryColumn ?? "",
      point: point ?? { lat: NaN, lng: NaN },
      limit: data.limit,
      maxDistance:
        rawDistance !== undefined
          ? Number.isNaN(rawDistance)
            ? NaN
            : convertToMeters(rawDistance, data.unit)
          : undefined,
      unit: data.unit,
      schema: data.schema,
    };
  })
  .refine((data) => data.table !== "", {
    error: "table (or tableName alias) is required",
  })
  .refine(
    (data) => !Number.isNaN(data.point.lat) && !Number.isNaN(data.point.lng),
    {
      error: "point (or lat/lng) is required",
    },
  )
  .refine(
    (data) =>
      data.maxDistance === undefined ||
      (Number.isFinite(data.maxDistance) && data.maxDistance >= 0),
    {
      error: "distance must be a non-negative number",
    },
  )
  .refine(
    (data) =>
      !data.unit ||
      ["meters", "m", "kilometers", "km", "miles", "mi"].includes(
        data.unit.toLowerCase(),
      ),
    {
      error:
        "unit must be a valid distance unit (meters, m, kilometers, km, miles, mi)",
    },
  )
  .refine(
    (data) =>
      Number.isNaN(data.point.lat) ||
      (data.point.lat >= -90 && data.point.lat <= 90),
    {
      error: "lat must be between -90 and 90 degrees",
    },
  )
  .refine(
    (data) =>
      Number.isNaN(data.point.lng) ||
      (data.point.lng >= -180 && data.point.lng <= 180),
    {
      error: "lng must be between -180 and 180 degrees",
    },
  );

// =============================================================================
// pg_point_in_polygon
// =============================================================================
export const PointInPolygonSchemaBase = z.object({
  table: z.string().optional().describe("Table with polygons"),
  tableName: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Geometry column"),
  geom: z.string().optional().describe("Alias for column"),
  geometry: z.string().optional().describe("Alias for column"),
  geometryColumn: z.string().optional().describe("Alias for column"),
  point: PointSchemaBase.optional().describe(
    "Point to check (supports lat/lng, latitude/longitude, or x/y)",
  ),
  lat: OptionalNumInput.describe("Latitude (-90 to 90)"),
  latitude: OptionalNumInput.describe("Alias for lat"),
  lng: OptionalNumInput.describe("Longitude (-180 to 180)"),
  lon: OptionalNumInput.describe("Alias for lng"),
  longitude: OptionalNumInput.describe("Alias for lng"),
  x: OptionalNumInput.describe("X coordinate"),
  y: OptionalNumInput.describe("Y coordinate"),
  limit: OptionalNumInput.describe(
    "Maximum rows to return (default: 10 to prevent large payloads, max: 1000; 0 = up to 1000)",
  ),
  schema: z.string().optional().describe("Schema name (default: public)"),
});

export const PointInPolygonSchema = z
  .preprocess(
    preprocessPostgisParams,
    PointInPolygonSchemaBase.extend({
      point: PointSchemaStrict.optional(),
      lat: StrictFiniteNumSchema,
      latitude: StrictFiniteNumSchema,
      lng: StrictFiniteNumSchema,
      lon: StrictFiniteNumSchema,
      longitude: StrictFiniteNumSchema,
      x: StrictFiniteNumSchema,
      y: StrictFiniteNumSchema,
      limit: StrictLimitZeroToThousandSchema,
    }),
  )
  .transform((data) => {
    let point = preprocessPoint(data.point, false);
    if (!point) {
      const lat = data.lat ?? data.latitude ?? data.y;
      const lng = data.lng ?? data.lon ?? data.longitude ?? data.x;
      if (lat !== undefined && lng !== undefined) {
        point = { lat, lng };
      }
    }
    return {
      table: data.table ?? data.tableName ?? "",
      column:
        data.column ?? data.geom ?? data.geometry ?? data.geometryColumn ?? "",
      point: point ?? { lat: NaN, lng: NaN },
      limit: data.limit,
      schema: data.schema,
    };
  })
  .refine((data) => data.table !== "", {
    error: "table (or tableName alias) is required",
  })
  .refine((data) => data.column !== "", {
    error: "column (or geom/geometry/geometryColumn alias) is required",
  })
  .refine(
    (data) => !Number.isNaN(data.point.lat) && !Number.isNaN(data.point.lng),
    {
      error: "point (or lat/lng) is required",
    },
  )
  .refine(
    (data) =>
      Number.isNaN(data.point.lat) ||
      (data.point.lat >= -90 && data.point.lat <= 90),
    {
      error: "lat must be between -90 and 90 degrees",
    },
  )
  .refine(
    (data) =>
      Number.isNaN(data.point.lng) ||
      (data.point.lng >= -180 && data.point.lng <= 180),
    {
      error: "lng must be between -180 and 180 degrees",
    },
  );

// =============================================================================
// pg_spatial_index
// =============================================================================
export const SpatialIndexSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Geometry column"),
  geom: z.string().optional().describe("Alias for column"),
  geometry: z.string().optional().describe("Alias for column"),
  geometryColumn: z.string().optional().describe("Alias for column"),
  name: z.string().optional().describe("Index name"),
  indexName: z.string().optional().describe("Alias for name"),
  ifNotExists: z
    .boolean()
    .optional()
    .describe("Skip if index already exists (returns { alreadyExists: true })"),
  schema: z.string().optional().describe("Schema name (default: public)"),
});

export const SpatialIndexSchema = z
  .preprocess(preprocessPostgisParams, SpatialIndexSchemaBase)
  .transform((data) => ({
    table: data.table ?? data.tableName ?? "",
    column:
      data.column ?? data.geom ?? data.geometry ?? data.geometryColumn ?? "",
    name: data.name ?? data.indexName,
    ifNotExists: data.ifNotExists,
    schema: data.schema,
  }))
  .refine((data) => data.table !== "", {
    error: "table (or tableName alias) is required",
  })
  .refine((data) => data.column !== "", {
    error: "column (or geom/geometry/geometryColumn alias) is required",
  });

export * from "./basic-spatial.js";
