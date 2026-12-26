/**
 * PostGIS Status Resource Helpers
 *
 * Recommendation, index-analysis, and per-response nonce-fencing helpers for the PostGIS status resource.
 */

import { SMALL_TABLE_THRESHOLD } from "../../../utils/query-helpers.js";
import { asString } from "../../../utils/type-guards.js";
import {
  InvalidIdentifierError,
  makeBoundedCatalogIndexName,
  quoteCatalogIdentifier,
} from "../../../utils/identifiers.js";
import { fenceUntrustedContent } from "../../../utils/log-sanitizer.js";
import {
  fenceMetadataComment,
  fenceMetadataIdentifier,
  fenceMetadataSqlExpr,
} from "../metadata-fencing.js";

export interface SpatialColumn {
  schema: string;
  table: string;
  column: string;
  type: string;
  srid: number;
  dimensions: number;
  rowCount: number;
}

export interface SpatialIndex {
  schema: string;
  table: string;
  indexName: string;
  column: string;
  indexType: string;
  size: string;
}

export interface UnindexedSpatialColumn {
  column: string;
  suggestedGistSql: string;
}

export interface PostgisResourceData {
  extensionInstalled: boolean;
  extensionVersion: string | null;
  fullVersion: string | null;
  spatialColumns: SpatialColumn[];
  columnCount: number;
  geometryCount: number;
  geographyCount: number;
  indexes: SpatialIndex[];
  indexCount: number;
  truncated: boolean;
  unindexedColumns: UnindexedSpatialColumn[];
  sridDistribution: { srid: number; count: number }[];
  typeGuidance?: {
    geometry: string;
    geography: string;
    recommendation: string;
  };
  recommendations: string[];
  error?: string;
}

export function createEmptyPostgisData(): PostgisResourceData {
  return {
    extensionInstalled: false,
    extensionVersion: null,
    fullVersion: null,
    spatialColumns: [],
    columnCount: 0,
    geometryCount: 0,
    geographyCount: 0,
    indexes: [],
    indexCount: 0,
    truncated: false,
    unindexedColumns: [],
    sridDistribution: [],
    recommendations: [],
  };
}

/**
 * [INTENT]: Identify spatial columns on larger tables lacking a spatial index (callers pre-filter `indexes` to GiST/SP-GiST/BRIN).
 * [INVARIANT]: Keys use JSON.stringify([schema, table, column]) to avoid delimiter collisions.
 */
export function findUnindexedSpatialColumns(
  spatialColumns: readonly SpatialColumn[],
  indexes: readonly SpatialIndex[],
  existingIndexRows: readonly Record<string, unknown>[],
): {
  unindexedColumns: UnindexedSpatialColumn[];
  unindexedKeys: Set<string>;
  smallTableCount: number;
} {
  const indexedColumns = new Set(
    indexes.map((i) => JSON.stringify([i.schema, i.table, i.column])),
  );
  const existingIndexNames = new Set(
    existingIndexRows.map((r) => asString(r["indexname"])),
  );

  const unindexedCols = spatialColumns.filter(
    (c) =>
      !indexedColumns.has(JSON.stringify([c.schema, c.table, c.column])) &&
      c.rowCount >= SMALL_TABLE_THRESHOLD,
  );
  const smallTableCount = spatialColumns.filter(
    (c) =>
      !indexedColumns.has(JSON.stringify([c.schema, c.table, c.column])) &&
      c.rowCount < SMALL_TABLE_THRESHOLD,
  ).length;

  const unindexedColumns: UnindexedSpatialColumn[] = [];
  for (const c of unindexedCols) {
    const gistName = makeBoundedCatalogIndexName(
      `idx_${c.table}_${c.column}_gist`,
      existingIndexNames,
    );
    existingIndexNames.add(gistName);
    try {
      const qSchema = quoteCatalogIdentifier(c.schema);
      const qTable = quoteCatalogIdentifier(c.table);
      const qCol = quoteCatalogIdentifier(c.column);
      unindexedColumns.push({
        column: `${c.schema}.${c.table}.${c.column}`,
        suggestedGistSql: `CREATE INDEX IF NOT EXISTS ${quoteCatalogIdentifier(gistName)} ON ${qSchema}.${qTable} USING GIST (${qCol});`,
      });
    } catch (err: unknown) {
      if (!(err instanceof InvalidIdentifierError)) throw err;
      unindexedColumns.push({
        column: `${c.schema}.${c.table}.${c.column}`,
        suggestedGistSql:
          "-- Create GiST index manually (identifier could not be safely quoted)",
      });
    }
  }

  return {
    unindexedColumns,
    unindexedKeys: new Set(
      unindexedCols.map((c) => JSON.stringify([c.schema, c.table, c.column])),
    ),
    smallTableCount,
  };
}

/**
 * [INTENT]: Populate human- and agent-readable PostGIS index, type, and SRID guidance.
 */
export function populatePostgisRecommendations(
  result: PostgisResourceData,
  smallTableCount: number,
  geographyLookupFailed = false,
  columnsTruncated = false,
  unindexedKeys: ReadonlySet<string> = new Set(),
): void {
  if (result.columnCount === 0) {
    result.recommendations.push(
      "No spatial columns found. Use pg_geometry_column to add geometry/geography columns.",
    );
  }
  if (result.unindexedColumns.length > 0) {
    const columnNames = result.unindexedColumns
      .slice(0, 3)
      .map((c) => c.column)
      .join(", ");
    const ellipsis = result.unindexedColumns.length > 3 ? "..." : "";
    result.recommendations.push(
      `${String(result.unindexedColumns.length)} spatial column(s) on larger tables without GiST/SP-GiST/BRIN indexes: ${columnNames}${ellipsis}. See unindexedColumns for ready-to-use CREATE INDEX SQL.`,
    );
  }
  if (smallTableCount > 0 && result.unindexedColumns.length === 0) {
    result.recommendations.push(
      `${String(smallTableCount)} unindexed spatial column(s) on small tables (<${String(SMALL_TABLE_THRESHOLD)} rows). Indexes optional for small tables.`,
    );
  }

  for (const col of result.spatialColumns) {
    const isUnindexed = unindexedKeys.has(
      JSON.stringify([col.schema, col.table, col.column]),
    );
    if (col.rowCount > 10000 && isUnindexed) {
      result.recommendations.push(
        `Large unindexed spatial column: ${col.table}.${col.column} (${String(col.rowCount)} rows). GiST index strongly recommended.`,
      );
    }
  }

  if (geographyLookupFailed) {
    result.recommendations.push(
      "geography_columns lookup failed; geography column counts and type guidance may be incomplete.",
    );
  } else if (
    !columnsTruncated &&
    result.geometryCount > 0 &&
    result.geographyCount === 0
  ) {
    result.recommendations.push(
      "Only geometry columns found. Consider geography type for global distance calculations over large areas.",
    );
  }

  result.typeGuidance = {
    geometry:
      "Geometry type: Planar (flat-earth) calculations. Faster computations. Best for: local areas, projected data, city/region level. Uses cartesian math.",
    geography:
      "Geography type: Spherical (round-earth) calculations. Accurate for global distances. Best for: global datasets, long-distance queries, GPS coordinates. Uses geodetic math.",
    recommendation: geographyLookupFailed
      ? "Geography column lookup failed; unable to verify whether geography columns are present."
      : columnsTruncated
        ? "Spatial column catalog exceeded 200 entries per view (geometry_columns/geography_columns); geometry/geography exclusivity guidance skipped."
        : result.geographyCount > 0 && result.geometryCount > 0
          ? "Using both types appropriately. Geometry for local operations, geography for global calculations."
          : result.geographyCount > 0
            ? "Using geography type - correct for global distance calculations."
            : result.columnCount === 0
              ? "No spatial columns found yet. Use geometry for local/projected data or geography for global distance calculations."
              : "Using geometry only. If calculating distances across continents or between far-apart cities, geography type provides more accurate results.",
  };

  const unknownSrid = result.spatialColumns.filter((c) => c.srid === 0);
  if (unknownSrid.length > 0) {
    result.recommendations.push(
      `${String(unknownSrid.length)} columns with SRID 0 (unknown). Set proper SRID for accurate calculations.`,
    );
  }
}

/**
 * [INTENT]: Fence all catalog-derived metadata, SQL expressions, and errors with a single per-response nonce.
 * [BOUNDARY]: Returns a new object without mutating the input record.
 */
export function fencePostgisResult(
  result: PostgisResourceData,
  nonce: string,
): PostgisResourceData {
  return {
    ...result,
    extensionVersion:
      result.extensionVersion !== null
        ? fenceMetadataComment(result.extensionVersion, nonce)
        : null,
    fullVersion:
      result.fullVersion !== null
        ? fenceMetadataComment(result.fullVersion, nonce)
        : null,
    spatialColumns: result.spatialColumns.map((c) => ({
      ...c,
      schema: fenceMetadataIdentifier(c.schema, nonce),
      table: fenceMetadataIdentifier(c.table, nonce),
      column: fenceMetadataIdentifier(c.column, nonce),
      type: fenceMetadataComment(c.type, nonce),
    })),
    indexes: result.indexes.map((idx) => ({
      ...idx,
      schema: fenceMetadataIdentifier(idx.schema, nonce),
      table: fenceMetadataIdentifier(idx.table, nonce),
      indexName: fenceMetadataIdentifier(idx.indexName, nonce),
      column: fenceMetadataIdentifier(idx.column, nonce),
      indexType: fenceMetadataIdentifier(idx.indexType, nonce),
    })),
    unindexedColumns: result.unindexedColumns.map((u) => ({
      column: fenceMetadataComment(u.column, nonce),
      suggestedGistSql: u.suggestedGistSql.trimStart().startsWith("--")
        ? fenceMetadataComment(u.suggestedGistSql, nonce)
        : fenceMetadataSqlExpr(u.suggestedGistSql, nonce),
    })),
    recommendations: result.recommendations.map((r) =>
      fenceMetadataComment(r, nonce),
    ),
    ...(result.error !== undefined
      ? { error: fenceUntrustedContent(result.error, 4096, nonce) }
      : {}),
  };
}
