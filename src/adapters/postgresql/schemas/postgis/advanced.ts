/**
 * postgres-mcp - PostGIS Advanced Schemas
 *
 * Advanced geospatial operation schemas: transform, cluster, standalone geometry.
 */

import { z } from "zod";

import { preprocessPostgisParams, convertToMeters } from "./utils.js";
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

const StrictPosIntSchema = z
  .preprocess(
    coerceStrictNumber,
    z
      .number()
      .int("must be an integer")
      .min(1, "must be greater than 0")
      .max(1000, "cannot exceed 1000")
      .refine(Number.isSafeInteger, "must be a positive safe integer")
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
// pg_geo_transform
// =============================================================================
export const GeoTransformSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  column: z.string().optional().describe("Geometry column"),
  geom: z.string().optional().describe("Alias for column"),
  geometryColumn: z.string().optional().describe("Alias for column"),
  fromSrid: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Source SRID"),
  sourceSrid: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Alias for fromSrid"),
  toSrid: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Target SRID"),
  targetSrid: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Alias for toSrid"),
  where: z.string().optional().describe("Filter condition"),
  limit: OptionalNumInput.describe(
    "Maximum rows to return (max: 1000; 0 = up to 1000)",
  ),
});

export const GeoTransformSchema = z
  .preprocess(
    preprocessPostgisParams,
    GeoTransformSchemaBase.extend({
      fromSrid: StrictSridSchema,
      sourceSrid: StrictSridSchema,
      toSrid: StrictSridSchema,
      targetSrid: StrictSridSchema,
      limit: StrictLimitZeroToThousandSchema,
    }),
  )
  .transform((data) => ({
    table: data.table ?? data.tableName ?? "",
    schema: data.schema,
    column: data.column ?? data.geom ?? data.geometryColumn ?? "",
    fromSrid: data.fromSrid ?? data.sourceSrid ?? 0,
    toSrid: data.toSrid ?? data.targetSrid ?? 0,
    where: data.where,
    limit: data.limit,
  }))
  .refine((data) => data.table !== "", {
    error: "table (or tableName alias) is required",
  })
  .refine((data) => data.column !== "", {
    error: "column (or geom/geometryColumn alias) is required",
  })
  .refine((data) => data.toSrid > 0, {
    error: "toSrid (or targetSrid alias) is required",
  });

// =============================================================================
// pg_geo_index_optimize
// =============================================================================
export const GeoIndexOptimizeSchemaBase = z.object({
  table: z
    .string()
    .optional()
    .describe("Specific table to analyze (or all spatial tables)"),
  tableName: z.string().optional().describe("Alias for table"),
  schema: z.string().optional().describe("Schema name (default: public)"),
});

export const GeoIndexOptimizeSchema = z
  .preprocess(preprocessPostgisParams, GeoIndexOptimizeSchemaBase)
  .transform((data) => ({
    table: data.table ?? data.tableName,
    schema: data.schema,
  }));

// =============================================================================
// pg_geo_cluster
// =============================================================================
export const GeoClusterSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  column: z.string().optional().describe("Geometry column name"),
  geom: z.string().optional().describe("Alias for column"),
  geometryColumn: z.string().optional().describe("Alias for column"),
  method: z
    .string()
    .optional()
    .describe("Clustering method (dbscan, kmeans - default: dbscan)"),
  algorithm: z.string().optional().describe("Alias for method"),
  eps: OptionalNumInput.describe("DBSCAN: Distance threshold"),
  distance: OptionalNumInput.describe("Alias for eps"),
  radius: OptionalNumInput.describe("Alias for eps"),
  epsg: OptionalNumInput.describe("Alias for eps (user typo fallback)"),
  minPoints: OptionalNumInput.describe("DBSCAN: Minimum points per cluster"),
  numClusters: OptionalNumInput.describe("K-Means: Number of clusters"),
  k: OptionalNumInput.describe("Alias for numClusters"),
  clusters: OptionalNumInput.describe("Alias for numClusters"),
  params: z
    .object({
      eps: OptionalNumInput,
      minPoints: OptionalNumInput,
      numClusters: OptionalNumInput,
      k: OptionalNumInput,
    })
    .optional()
    .describe("Algorithm parameters object (top-level params take precedence)"),
  where: z.string().optional().describe("WHERE clause filter"),
  limit: OptionalNumInput.describe(
    "Maximum rows to return (max: 1000; 0 = up to 1000)",
  ),
});

export const GeoClusterSchema = z
  .preprocess(
    preprocessPostgisParams,
    GeoClusterSchemaBase.extend({
      eps: StrictFiniteNumSchema,
      distance: StrictFiniteNumSchema,
      radius: StrictFiniteNumSchema,
      epsg: StrictFiniteNumSchema,
      minPoints: StrictPosIntSchema,
      numClusters: StrictPosIntSchema,
      k: StrictPosIntSchema,
      clusters: StrictPosIntSchema,
      params: z
        .object({
          eps: StrictFiniteNumSchema,
          minPoints: StrictPosIntSchema,
          numClusters: StrictPosIntSchema,
          k: StrictPosIntSchema,
        })
        .optional(),
      limit: StrictLimitZeroToThousandSchema,
    }),
  )
  .transform((data) => {
    const paramsObj = data.params ?? {};
    return {
      table: data.table ?? data.tableName ?? "",
      schema: data.schema,
      column: data.column ?? data.geom ?? data.geometryColumn ?? "",
      method: data.method ?? data.algorithm,
      eps:
        data.eps ?? data.distance ?? data.radius ?? data.epsg ?? paramsObj.eps,
      minPoints: data.minPoints ?? paramsObj.minPoints,
      numClusters:
        data.numClusters ??
        data.k ??
        data.clusters ??
        paramsObj.numClusters ??
        paramsObj.k,
      where: data.where,
      limit: data.limit,
    };
  })
  .refine((data) => data.table !== "", {
    error: "table (or tableName alias) is required",
  })
  .refine((data) => data.column !== "", {
    error: "column (or geom/geometryColumn alias) is required",
  })
  .refine(
    (data) =>
      !data.method || ["dbscan", "kmeans"].includes(data.method.toLowerCase()),
    { error: "method must be 'dbscan' or 'kmeans'" },
  );

// =============================================================================
// Standalone Geometry Tools
// =============================================================================

// pg_geometry_buffer
export const GeometryBufferSchemaBase = z.object({
  geometry: z.string().optional().describe("WKT or GeoJSON geometry string"),
  wkt: z.string().optional().describe("Alias for geometry (WKT format)"),
  geojson: z
    .string()
    .optional()
    .describe("Alias for geometry (GeoJSON format)"),
  distance: OptionalNumInput.describe(
    "Buffer distance (in meters by default)",
  ),
  radius: OptionalNumInput.describe("Alias for distance"),
  meters: OptionalNumInput.describe("Alias for distance"),
  unit: z
    .string()
    .optional()
    .describe(
      "Distance unit (meters, kilometers, miles, m, km, mi - default: meters)",
    ),
  simplify: OptionalNumInput.describe(
    "Simplification tolerance in meters (default: none). Higher values = fewer points. Set to reduce payload size.",
  ),
  srid: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Spatial Reference ID (default: 4326 for WGS84)"),
});

export const GeometryBufferSchema = GeometryBufferSchemaBase.extend({
  distance: StrictFiniteNumSchema,
  radius: StrictFiniteNumSchema,
  meters: StrictFiniteNumSchema,
  simplify: StrictFiniteNumSchema,
  srid: StrictSridSchema,
})
  .transform(
  (data) => {
    const rawDistance = data.distance ?? data.radius ?? data.meters ?? 0;
    return {
      geometry: data.geometry ?? data.wkt ?? data.geojson ?? "",
      distance: convertToMeters(rawDistance, data.unit),
      unit: data.unit,
      simplify: data.simplify,
      srid: data.srid,
    };
  },
)
  .refine((data) => data.geometry !== "", {
    error: "geometry (or wkt/geojson alias) is required",
  })
  .refine((data) => Number.isFinite(data.distance) && data.distance !== 0, {
    error: "distance (or radius/meters alias) is required and cannot be zero",
  })
  .refine(
    (data) =>
      data.simplify === undefined ||
      (Number.isFinite(data.simplify) && data.simplify >= 0),
    {
      error: "simplify must be a non-negative number if provided",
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
  );

// pg_geometry_intersection
export const GeometryIntersectionSchemaBase = z.object({
  geometry1: z.string().optional().describe("First WKT or GeoJSON geometry"),
  geom1: z.string().optional().describe("Alias for geometry1"),
  geometry2: z.string().optional().describe("Second WKT or GeoJSON geometry"),
  geom2: z.string().optional().describe("Alias for geometry2"),
});

export const GeometryIntersectionSchema =
  GeometryIntersectionSchemaBase.partial()
    .transform((data) => ({
      geometry1: data.geometry1 ?? data.geom1 ?? "",
      geometry2: data.geometry2 ?? data.geom2 ?? "",
    }))
    .refine((data) => data.geometry1 !== "", {
      error: "geometry1 is required",
    })
    .refine((data) => data.geometry2 !== "", {
      error: "geometry2 is required",
    });

// pg_geometry_transform
export const GeometryTransformSchemaBase = z.object({
  geometry: z.string().optional().describe("WKT or GeoJSON geometry string"),
  wkt: z.string().optional().describe("Alias for geometry"),
  geojson: z.string().optional().describe("Alias for geometry"),
  fromSrid: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Source SRID (e.g., 4326 for WGS84)"),
  sourceSrid: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Alias for fromSrid"),
  toSrid: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Target SRID (e.g., 3857 for Web Mercator)"),
  targetSrid: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Alias for toSrid"),
});

export const GeometryTransformSchema = GeometryTransformSchemaBase.extend({
  fromSrid: StrictSridSchema,
  sourceSrid: StrictSridSchema,
  toSrid: StrictSridSchema,
  targetSrid: StrictSridSchema,
})
  .transform(
  (data) => ({
    geometry: data.geometry ?? data.wkt ?? data.geojson ?? "",
    fromSrid: data.fromSrid ?? data.sourceSrid ?? 4326,
    toSrid: data.toSrid ?? data.targetSrid ?? 0,
  }),
)
  .refine((data) => data.geometry !== "", {
    error: "geometry (or wkt/geojson alias) is required",
  })
  .refine((data) => data.toSrid > 0, {
    error: "toSrid (or targetSrid alias) is required",
  });
