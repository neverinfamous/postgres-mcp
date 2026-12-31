/**
 * PostGIS Status Resource
 *
 * Provides PostGIS extension status, spatial columns, and index information.
 */

import type { PostgresAdapter } from "../postgres-adapter.js";
import type { ResourceDefinition } from "../../../types/index.js";
import { LOW_PRIORITY } from "../../../utils/resource-annotations.js";
import { stringifyWithTokenEstimate } from "../../../utils/tokens.js";
import { toStr } from "../../../utils/query-helpers.js";
import {
  MAX_ERROR_SCAN_CHARS,
  createResponseFenceNonce,
  redactPgSqlLiterals,
  sanitizeLogText,
} from "../../../utils/log-sanitizer.js";
import { logger } from "../../../utils/logger.js";
import { getPgSqlState } from "../tools/core/error-helpers.js";
import {
  createEmptyPostgisData,
  fencePostgisResult,
  findUnindexedSpatialColumns,
  populatePostgisRecommendations,
  type PostgisResourceData,
  type SpatialColumn,
  type SpatialIndex,
} from "./postgis-helpers.js";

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
            error: sanitizeLogText(redactPgSqlLiterals(msg.slice(0, MAX_ERROR_SCAN_CHARS))).slice(0, 1024),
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
     JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY((idx.indkey::int2[])[0 : idx.indnkeyatts - 1])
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

async function populatePostgisData(
  adapter: PostgresAdapter,
  result: PostgisResourceData,
): Promise<void> {
  const [versionRes, colRes, idxRes, existingIdxRes] = await Promise.all([
    adapter
      .executeQuery(`SELECT LEFT(PostGIS_Full_Version(), 8193) as version`)
      .catch((err: unknown) => {
        const state = getPgSqlState(err);
        if (state !== "42P01" && state !== "42883") {
          const msg = err instanceof Error ? err.message : String(err);
          logger.warn("PostGIS_Full_Version lookup failed", {
            error: sanitizeLogText(redactPgSqlLiterals(msg.slice(0, MAX_ERROR_SCAN_CHARS))).slice(0, 1024),
          });
        }
        return null;
      }),
    fetchSpatialColumns(adapter),
    fetchSpatialIndexes(adapter),
    adapter.executeQuery(
      `SELECT indexname FROM pg_indexes WHERE schemaname NOT IN ('pg_catalog', 'information_schema') ORDER BY indexname, schemaname LIMIT 501`,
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
        return stringifyWithTokenEstimate(result);
      }
      const nonce = createResponseFenceNonce();

      result.extensionInstalled = true;
      const extVersion = extCheck.rows[0]?.["extversion"];
      result.extensionVersion =
        typeof extVersion === "string" ? extVersion : null;

      try {
        await populatePostgisData(adapter, result);
      } catch (err: unknown) {
        const message = (err instanceof Error ? err.message : String(err)).slice(
          0,
          MAX_ERROR_SCAN_CHARS,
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
        fencePostgisResult(result, nonce),
      );
    },
  };
}
