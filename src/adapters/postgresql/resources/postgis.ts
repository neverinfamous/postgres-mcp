/**
 * PostGIS Status Resource
 *
 * Provides PostGIS extension status, spatial columns, and index information.
 */

import type { PostgresAdapter } from "../postgres-adapter.js";
import type { ResourceDefinition } from "../../../types/index.js";
import { LOW_PRIORITY } from "../../../utils/resource-annotations.js";
import { stringifyWithTokenEstimate } from "../../../utils/tokens.js";
import { toStr, SMALL_TABLE_THRESHOLD } from "../../../utils/query-helpers.js";
import { asString } from "../../../utils/type-guards.js";
import {
  InvalidIdentifierError,
  makeBoundedCatalogIndexName,
  quoteCatalogIdentifier,
} from "../../../utils/identifiers.js";
import {
  createResponseFenceNonce,
  fenceUntrustedContent,
  redactPgSqlLiterals,
  sanitizeLogText,
} from "../../../utils/log-sanitizer.js";
import { logger } from "../../../utils/logger.js";
import { getPgSqlState } from "../tools/core/error-helpers.js";
import {
  fenceMetadataComment,
  fenceMetadataIdentifier,
  fenceMetadataSqlExpr,
} from "../metadata-fencing.js";

interface SpatialColumn {
  schema: string;
  table: string;
  column: string;
  type: string;
  srid: number;
  dimensions: number;
  rowCount: number;
}

interface SpatialIndex {
  schema: string;
  table: string;
  indexName: string;
  column: string;
  indexType: string;
  size: string;
}

interface UnindexedSpatialColumn {
  column: string;
  suggestedGistSql: string;
}

interface PostgisResourceData {
  extensionInstalled: boolean;
  extensionVersion: string | null;
  fullVersion: string | null;
  spatialColumns: SpatialColumn[];
  columnCount: number;
  geometryCount: number;
  geographyCount: number;
  indexes: SpatialIndex[];
  indexCount: number;
  truncated?: boolean;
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

function createEmptyPostgisData(): PostgisResourceData {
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
    unindexedColumns: [],
    sridDistribution: [],
    recommendations: [],
  };
}

async function fetchSpatialColumns(
  adapter: PostgresAdapter,
): Promise<{
  spatialColumns: SpatialColumn[];
  geographyCount: number;
  geographyLookupFailed: boolean;
  columnsTruncated: boolean;
}> {
  let geographyLookupFailed = false;
  const [columnsResult, geoColumnsResult] = await Promise.all([
    adapter.executeQuery(
      `SELECT gc.f_table_schema, gc.f_table_name, gc.f_geometry_column,
              gc.type, gc.srid, gc.coord_dimension,
              COALESCE(s.n_live_tup, 0) as row_count
       FROM geometry_columns gc
       LEFT JOIN pg_stat_user_tables s
          ON s.schemaname = gc.f_table_schema AND s.relname = gc.f_table_name
       ORDER BY gc.f_table_schema, gc.f_table_name, gc.f_geometry_column
       LIMIT 201`,
    ),
    adapter
      .executeQuery(
        `SELECT gc.f_table_schema, gc.f_table_name, gc.f_geography_column,
                gc.type, gc.srid, gc.coord_dimension,
                COALESCE(s.n_live_tup, 0) as row_count
         FROM geography_columns gc
         LEFT JOIN pg_stat_user_tables s
            ON s.schemaname = gc.f_table_schema AND s.relname = gc.f_table_name
         ORDER BY gc.f_table_schema, gc.f_table_name, gc.f_geography_column
         LIMIT 201`,
      )
      .catch((err: unknown) => {
        const state = getPgSqlState(err);
        if (state !== "42P01" && state !== "42883") {
          geographyLookupFailed = true;
          const msg = err instanceof Error ? err.message : String(err);
          logger.warn("PostGIS geography_columns lookup failed", {
            error: sanitizeLogText(redactPgSqlLiterals(msg.slice(0, 8192))).slice(0, 1024),
          });
        }
        return null;
      }),
  ]);

  const geomRows = columnsResult.rows ?? [];
  const geoRows = geoColumnsResult?.rows ?? [];
  const columnsTruncated = geomRows.length > 200 || geoRows.length > 200;
  const spatialColumns: SpatialColumn[] = geomRows.slice(0, 200).map(
    (row) => ({
      schema: toStr(row["f_table_schema"]),
      table: toStr(row["f_table_name"]),
      column: toStr(row["f_geometry_column"]),
      type: toStr(row["type"]),
      srid: Number(row["srid"] ?? 0),
      dimensions: Number(row["coord_dimension"] ?? 2),
      rowCount: Number(row["row_count"] ?? 0),
    }),
  );

  let geographyCount = 0;
  for (const row of geoRows.slice(0, 200)) {
    spatialColumns.push({
      schema: toStr(row["f_table_schema"]),
      table: toStr(row["f_table_name"]),
      column: toStr(row["f_geography_column"]),
      type: `geography(${toStr(row["type"])})`,
      srid: Number(row["srid"] ?? 4326),
      dimensions: Number(row["coord_dimension"] ?? 2),
      rowCount: Number(row["row_count"] ?? 0),
    });
    geographyCount++;
  }

  return { spatialColumns, geographyCount, geographyLookupFailed, columnsTruncated };
}

async function fetchSpatialIndexes(
  adapter: PostgresAdapter,
): Promise<SpatialIndex[]> {
  const indexResult = await adapter.executeQuery(
    `SELECT n.nspname as schema_name, t.relname as table_name,
            i.relname as index_name, a.attname as column_name,
            am.amname as index_type,
            pg_size_pretty(pg_relation_size(i.oid)) as index_size
     FROM pg_index idx
     JOIN pg_class i ON idx.indexrelid = i.oid
     JOIN pg_class t ON idx.indrelid = t.oid
     JOIN pg_namespace n ON t.relnamespace = n.oid
     JOIN pg_am am ON i.relam = am.oid
     JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(idx.indkey)
     JOIN pg_type ty ON a.atttypid = ty.oid
     WHERE am.amname IN ('gist', 'spgist', 'brin')
       AND ty.typname IN ('geometry', 'geography')
       AND n.nspname NOT IN ('pg_catalog', 'information_schema')
     ORDER BY n.nspname, t.relname, i.relname, a.attname
     LIMIT 201`,
  );

  return (indexResult.rows ?? []).map((row) => ({
    schema: toStr(row["schema_name"]),
    table: toStr(row["table_name"]),
    indexName: toStr(row["index_name"]),
    column: toStr(row["column_name"]),
    indexType: toStr(row["index_type"]),
    size: toStr(row["index_size"]) || "0 bytes",
  }));
}

function findUnindexedSpatialColumns(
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
    unindexedKeys: new Set(unindexedCols.map((c) => JSON.stringify([c.schema, c.table, c.column]))),
    smallTableCount,
  };
}

function populatePostgisRecommendations(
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
      `${String(result.unindexedColumns.length)} spatial column(s) on larger tables without GiST indexes: ${columnNames}${ellipsis}. See unindexedColumns for ready-to-use CREATE INDEX SQL.`,
    );
  }
  if (smallTableCount > 0 && result.unindexedColumns.length === 0) {
    result.recommendations.push(
      `${String(smallTableCount)} unindexed spatial column(s) on small tables (<${String(SMALL_TABLE_THRESHOLD)} rows). Indexes optional for small tables.`,
    );
  }

  for (const col of result.spatialColumns) {
    const isUnindexed = unindexedKeys.has(JSON.stringify([col.schema, col.table, col.column]));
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
  } else if (!columnsTruncated && result.geometryCount > 0 && result.geographyCount === 0) {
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

function fencePostgisResult(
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

async function populatePostgisData(
  adapter: PostgresAdapter,
  result: PostgisResourceData,
): Promise<void> {
  const [versionRes, colRes, idxRes, existingIdxRes] = await Promise.all([
    adapter
      .executeQuery(`SELECT PostGIS_Full_Version() as version`)
      .catch((err: unknown) => {
        const state = getPgSqlState(err);
        if (state !== "42P01" && state !== "42883") {
          const msg = err instanceof Error ? err.message : String(err);
          logger.warn("PostGIS_Full_Version lookup failed", {
            error: sanitizeLogText(redactPgSqlLiterals(msg.slice(0, 8192))).slice(0, 1024),
          });
        }
        return null;
      }),
    fetchSpatialColumns(adapter),
    fetchSpatialIndexes(adapter),
    adapter.executeQuery(
      `SELECT indexname FROM pg_indexes WHERE schemaname NOT IN ('pg_catalog', 'information_schema') ORDER BY indexname LIMIT 501`,
    ),
  ]);
  const fullVersion = versionRes?.rows?.[0]?.["version"];
  result.fullVersion = typeof fullVersion === "string" ? fullVersion : null;
  result.spatialColumns = colRes.spatialColumns;
  result.geographyCount = colRes.geographyCount;
  result.columnCount = colRes.spatialColumns.length;
  result.geometryCount = result.columnCount - colRes.geographyCount;
  const cappedIdx = idxRes.slice(0, 200);
  result.indexes = cappedIdx;
  result.indexCount = cappedIdx.length;

  const existingIdxRows = existingIdxRes.rows ?? [];
  // [INVARIANT]: Suppress unindexed suggestions when index queries exceed LIMIT to avoid false positives.
  const catalogsTruncated =
    idxRes.length > 200 || existingIdxRows.length > 500;
  const { unindexedColumns, unindexedKeys, smallTableCount } = catalogsTruncated
    ? { unindexedColumns: [], unindexedKeys: new Set<string>(), smallTableCount: 0 }
    : findUnindexedSpatialColumns(colRes.spatialColumns, cappedIdx, existingIdxRows);
  result.unindexedColumns = unindexedColumns;

  const sridCounts = new Map<number, number>();
  for (const col of colRes.spatialColumns) {
    sridCounts.set(col.srid, (sridCounts.get(col.srid) ?? 0) + 1);
  }
  result.sridDistribution = Array.from(sridCounts.entries())
    .map(([srid, count]) => ({ srid, count }))
    .sort((a, b) => b.count - a.count || a.srid - b.srid);
  populatePostgisRecommendations(result, smallTableCount, colRes.geographyLookupFailed, colRes.columnsTruncated, unindexedKeys);
  if (colRes.columnsTruncated) {
    result.truncated = true;
    result.recommendations.push(
      "Spatial column analysis stopped at 200 entries per view (geometry_columns/geography_columns); additional columns were not inspected.",
    );
  }
  if (catalogsTruncated) {
    result.truncated = true;
    result.recommendations.push(
      "Unindexed spatial column analysis was skipped because the index catalog query reached its LIMIT (200 spatial / 500 total indexes).",
    );
  }
}

export function createPostgisResource(
  adapter: PostgresAdapter,
): ResourceDefinition {
  return {
    uri: "postgres://postgis",
    name: "PostGIS Status",
    description:
      "PostGIS extension status, spatial columns, index usage, and optimization recommendations",
    mimeType: "application/json",
    annotations: LOW_PRIORITY,
    ttlMs: 0,
    cacheScope: "private",
    handler: async (): Promise<string> => {
      const result = createEmptyPostgisData();
      const extCheck = await adapter.executeQuery(
        `SELECT extversion FROM pg_extension WHERE extname = 'postgis'`,
      );
      if (!extCheck.rows || extCheck.rows.length === 0) {
        result.recommendations.push(
          "PostGIS extension is not installed. Use pg_postgis_create_extension to enable geospatial operations.",
        );
        return stringifyWithTokenEstimate(
          fencePostgisResult(result, createResponseFenceNonce()),
        );
      }

      result.extensionInstalled = true;
      const extVersion = extCheck.rows[0]?.["extversion"];
      result.extensionVersion =
        typeof extVersion === "string" ? extVersion : null;

      try {
        await populatePostgisData(adapter, result);
      } catch (err: unknown) {
        const message = (err instanceof Error ? err.message : String(err)).slice(
          0,
          8192,
        );
        const sanitized = sanitizeLogText(redactPgSqlLiterals(message));
        logger.warn("PostGIS resource query failed", {
          error: sanitized.slice(0, 1024),
        });
        result.error = sanitized;
        result.recommendations.push(
          "Error querying PostGIS data. Check permissions on geometry_columns view.",
        );
      }

      return stringifyWithTokenEstimate(
        fencePostgisResult(result, createResponseFenceNonce()),
      );
    },
  };
}
