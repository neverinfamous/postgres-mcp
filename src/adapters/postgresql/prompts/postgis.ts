/**
 * PostGIS Setup Prompt
 *
 * Complete guide for setting up geospatial operations with PostGIS.
 */

import type { PromptDefinition, RequestContext } from "../../../types/index.js";

const POSTGIS_USE_CASES: Record<string, string> = {
  mapping: `
\`\`\`sql
CREATE TABLE locations (
    id SERIAL PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    description TEXT,
    location GEOGRAPHY(POINT, 4326),  -- WGS84 (GPS)
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO locations (name, location)
VALUES ('San Francisco', ST_GeographyFromText('POINT(-122.4194 37.7749)'));
\`\`\`
`,
  distance_calc: `
\`\`\`sql
CREATE TABLE points_of_interest (
    id SERIAL PRIMARY KEY,
    name VARCHAR(255),
    category VARCHAR(50),
    location GEOGRAPHY(POINT, 4326)
);

-- Find nearest POIs
SELECT name,
    ST_Distance(location, ST_GeographyFromText('POINT(-122.4194 37.7749)')) / 1000 as distance_km
FROM points_of_interest
ORDER BY location <-> ST_GeographyFromText('POINT(-122.4194 37.7749)')
LIMIT 10;
\`\`\`
`,
  spatial_analysis: `
\`\`\`sql
CREATE TABLE regions (
    id SERIAL PRIMARY KEY,
    name VARCHAR(255),
    boundary GEOGRAPHY(POLYGON, 4326),
    properties JSONB
);

-- Check if point is within region
SELECT r.name FROM regions r
WHERE ST_Contains(r.boundary::geometry,
    ST_GeographyFromText('POINT(-122.4194 37.7749)')::geometry);
\`\`\`
`,
  routing: `
\`\`\`sql
CREATE TABLE roads (
    id SERIAL PRIMARY KEY,
    name VARCHAR(255),
    road_type VARCHAR(50),
    geometry GEOGRAPHY(LINESTRING, 4326),
    length_meters FLOAT
);

-- Find roads within 1km
SELECT name, road_type FROM roads
WHERE ST_DWithin(geometry,
    ST_GeographyFromText('POINT(-122.4194 37.7749)'), 1000);
\`\`\`
`,
};

const POSTGIS_INDEX_TARGETS: Record<string, { table: string; column: string }> = {
  mapping: { table: "locations", column: "location" },
  distance_calc: { table: "points_of_interest", column: "location" },
  spatial_analysis: { table: "regions", column: "boundary" },
  routing: { table: "roads", column: "geometry" },
};

function buildPostgisFooter(target: { table: string; column: string }): string {
  return `
### 5. Common Spatial Queries

**Distance Queries:**
Use \`pg_distance\`:
\`\`\`
pg_distance(
    table: "${target.table}",
    column: "${target.column}",
    point: { lat: 37.7749, lng: -122.4194 },
    maxDistance: 10000,
    unit: "meters"
)
\`\`\`

**Containment Queries:**
Use \`pg_point_in_polygon\` to check if points fall within polygons stored in a table column.

**Buffer Operations:**
Use \`pg_buffer\` or \`pg_geometry_buffer\` to create buffer zones.

### 6. GeoJSON Output

\`\`\`sql
SELECT jsonb_build_object(
    'type', 'Feature',
    'geometry', ST_AsGeoJSON(${target.column})::jsonb,
    'properties', jsonb_build_object('name', name)
) as geojson
FROM ${target.table};
\`\`\`

## Available Tools

| Tool | Purpose |
|------|---------|
| \`pg_postgis_create_extension\` | Enable PostGIS extension |
| \`pg_geometry_column\` | Add geometry/geography column |
| \`pg_spatial_index\` | Create spatial GiST index |
| \`pg_distance\` | Calculate distance between points |
| \`pg_buffer\` | Create buffer around table geometries |
| \`pg_intersection\` | Find intersection of table geometries |
| \`pg_point_in_polygon\` | Check if a point lies within table polygons |
| \`pg_bounding_box\` | Get bounding box of geometry |
| \`pg_geocode\` | Create point geometry from latitude/longitude coordinates |
| \`pg_geometry_buffer\` | Create buffer around standalone WKT/GeoJSON geometry |
| \`pg_geometry_intersection\` | Compute intersection of two standalone WKT/GeoJSON geometries |
| \`pg_geometry_transform\` | Reproject standalone WKT/GeoJSON geometry between SRIDs |
| \`pg_geo_transform\` | Transform table geometry column coordinates between SRIDs |
| \`pg_geo_cluster\` | Cluster spatial data |
| \`pg_geo_index_optimize\` | Analyze spatial index performance |

## Best Practices

1. **Always use spatial indexes** - 100x+ performance improvement
2. **Choose appropriate SRID** - 4326 for global, local SRID for regional
3. **Use geography for distance** - More accurate than geometry for Earth
4. **Validate geometries** - Use ST_IsValid()
5. **VACUUM ANALYZE regularly**

## Common Pitfalls

- ❌ Mixing geometry and geography without casting
- ❌ Not using spatial indexes for large datasets
- ❌ Using wrong SRID for coordinate system
- ❌ Calculating area/distance on lat/lon without geography type

**Pro Tip:** PostGIS is PostgreSQL's GIS superpower - it's the industry standard for spatial databases!

Inspect live spatial columns and indexes with \`postgres://postgis\`.`;
}

export function createSetupPostgisPrompt(): PromptDefinition {
  return {
    name: "pg_setup_postgis",
    description:
      "Complete guide for setting up geospatial operations with PostGIS including spatial types, indexing, and queries.",
    arguments: [
      {
        name: "useCase",
        description:
          "Use case: mapping, distance_calc, spatial_analysis, routing",
        required: false,
      },
    ],
    handler: (
      args: Record<string, string>,
      _context: RequestContext,
    ): Promise<string> => {
      const rawUseCase = args["useCase"] ?? "mapping";
      const useCase = Object.hasOwn(POSTGIS_USE_CASES, rawUseCase)
        ? rawUseCase
        : "mapping";
      const title = useCase
        .split("_")
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(" ");
      const typeAdvice =
        useCase === "mapping" ||
        useCase === "routing" ||
        useCase === "distance_calc"
          ? "Geography for global/spherical distance calculations"
          : "Geography (used in the example below) or Geometry for projected local analysis";
      const target = Object.hasOwn(POSTGIS_INDEX_TARGETS, useCase)
        ? (POSTGIS_INDEX_TARGETS[useCase] ?? {
            table: "locations",
            column: "location",
          })
        : {
            table: "locations",
            column: "location",
          };
      const example = POSTGIS_USE_CASES[useCase] ?? "";
      const indexSection = `
### 4. Create Spatial Index

\`\`\`sql
CREATE INDEX idx_${target.table}_geog ON ${target.table} USING GIST (${target.column});
\`\`\`
`;

      return Promise.resolve(`# PostGIS Setup Guide - ${title}

## PostGIS Overview

PostGIS provides:
- 400+ spatial functions
- Spatial indexing (GiST, BRIN, SP-GiST)
- Geometry and Geography data types
- Spatial relationship analysis

## Setup Steps

### 1. Install PostGIS

\`\`\`sql
CREATE EXTENSION IF NOT EXISTS postgis;
SELECT PostGIS_Full_Version();
\`\`\`

### 2. Spatial Data Types

**Geometry (Planar):** For local/regional mapping, uses projected coordinates
**Geography (Spherical):** For global mapping, uses lat/lon (WGS84)

**For ${useCase}:** Use ${typeAdvice}.

### 3. Create Spatial Table
${example}${indexSection}${buildPostgisFooter(target)}`);
    },
  };
}
