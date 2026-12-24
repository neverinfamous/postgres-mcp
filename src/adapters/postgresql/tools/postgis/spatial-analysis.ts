/**
 * PostgreSQL PostGIS Extension Tools - Spatial Analysis
 *
 * Spatial index optimization and spatial clustering tools.
 * 2 tools total.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  type ToolDefinition,
  type RequestContext,
  QueryError,
  ValidationError,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { executeReadOnlyQuery } from "../core/read-only-query.js";
import {
  sanitizeIdentifier,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import { sanitizeWhereClause } from "../../../../utils/where-clause.js";
import { asOptionalString, isRecord } from "../../../../utils/type-guards.js";
import {
  createResponseFenceNonce,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";
import { fenceMetadataIdentifier } from "../../metadata-fencing.js";
import {
  GeoIndexOptimizeSchemaBase,
  GeoIndexOptimizeSchema,
  GeoClusterSchemaBase,
  GeoClusterSchema,
  GeoIndexOptimizeOutputSchema,
  GeoClusterOutputSchema,
} from "../../schemas/index.js";

// =============================================================================
// pg_geo_index_optimize
// =============================================================================

function buildIndexRecommendations(
  indexRows: readonly Record<string, unknown>[],
  tableRows: readonly Record<string, unknown>[],
  nonce: string,
): string[] {
  const recommendations: string[] = [];
  for (const idx of indexRows) {
    const scans = Number(idx["index_scans"] ?? 0);
    const sizeBytes = Number(idx["index_size_bytes"] ?? 0);
    const fencedIdx = fenceMetadataIdentifier(
      String(idx["index_name"]),
      nonce,
    );
    const fencedTbl = fenceMetadataIdentifier(
      String(idx["table_name"]),
      nonce,
    );
    if (scans === 0 && sizeBytes > 1024 * 1024) {
      recommendations.push(
        `Index "${fencedIdx}" on ${fencedTbl} is unused but takes ${String(idx["index_size"])}. Consider dropping it.`,
      );
    }
    if (scans > 0 && sizeBytes > 100 * 1024 * 1024) {
      recommendations.push(
        `Large spatial index "${fencedIdx}" (${String(idx["index_size"])}). Consider partitioning the table for better performance.`,
      );
    }
  }
  const indexedTables = new Set(indexRows.map((idx) => idx["table_name"]));
  for (const table of tableRows) {
    const rowCount = Number(table["row_count"] ?? 0);
    const hasIndex = indexedTables.has(table["table_name"]);
    if (rowCount > 10000 && !hasIndex) {
      const fencedTbl = fenceMetadataIdentifier(
        String(table["table_name"]),
        nonce,
      );
      recommendations.push(
        `Table "${fencedTbl}" has ${String(rowCount)} rows but no spatial index. Consider adding a GiST index.`,
      );
    }
  }
  return recommendations;
}

async function diagnoseMissingSpatialTable(
  adapter: PostgresAdapter,
  schemaName: string,
  table: string,
): Promise<Record<string, unknown>> {
  const tableCheck = await adapter.executeQuery(
    `SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2`,
    [schemaName, table],
  );
  if ((tableCheck.rows?.length ?? 0) === 0) {
    return {
      success: false,
      error: `Table "${sanitizeLogText(schemaName)}.${sanitizeLogText(table)}" does not exist.`,
      code: "TABLE_NOT_FOUND",
      category: "query",
      recoverable: false,
      suggestion: `Use pg_list_tables to see available tables.`,
    };
  }
  return {
    success: false,
    error: `Table "${sanitizeLogText(schemaName)}.${sanitizeLogText(table)}" has no spatial columns.`,
    code: "COLUMN_NOT_FOUND",
    category: "query",
    recoverable: false,
    suggestion: `Use pg_geometry_column to add a spatial column.`,
  };
}

function fenceSpatialRow(
  row: Record<string, unknown>,
  nonce: string,
): Record<string, unknown> {
  return {
    ...row,
    ...(typeof row["table_name"] === "string"
      ? { table_name: fenceMetadataIdentifier(row["table_name"], nonce) }
      : {}),
    ...(typeof row["index_name"] === "string"
      ? { index_name: fenceMetadataIdentifier(row["index_name"], nonce) }
      : {}),
    ...(typeof row["column_name"] === "string"
      ? { column_name: fenceMetadataIdentifier(row["column_name"], nonce) }
      : {}),
  };
}

async function handleGeoIndexOptimize(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = GeoIndexOptimizeSchema.parse(params ?? {});
    const schemaName = parsed.schema ?? "public";
    const indexParams: unknown[] = [schemaName];
    if (parsed.table !== undefined) indexParams.push(parsed.table);

    const indexQuery = `
      SELECT c.relname as table_name, i.relname as index_name, a.attname as column_name,
        pg_size_pretty(pg_relation_size(i.oid)) as index_size, pg_relation_size(i.oid) as index_size_bytes,
        idx_scan as index_scans, idx_tup_read as tuples_read, idx_tup_fetch as tuples_fetched
      FROM pg_index x JOIN pg_class c ON c.oid = x.indrelid JOIN pg_class i ON i.oid = x.indexrelid
      JOIN pg_am am ON am.oid = i.relam
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(x.indkey)
      JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_type t ON t.oid = a.atttypid
      LEFT JOIN pg_stat_user_indexes s ON s.indexrelid = i.oid
      WHERE n.nspname = $1 AND am.amname IN ('gist', 'spgist')
      AND t.typname IN ('geometry', 'geography') ${parsed.table !== undefined ? `AND c.relname = $2` : ""}
      ORDER BY index_size_bytes DESC`;
    const tableStatsQuery = `
      SELECT c.relname as table_name, n_live_tup as row_count, pg_size_pretty(pg_table_size(c.oid)) as table_size
      FROM pg_stat_user_tables t JOIN pg_class c ON c.oid = t.relid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 ${parsed.table !== undefined ? `AND c.relname = $2` : ""}
      AND EXISTS (SELECT 1 FROM pg_attribute a JOIN pg_type pt ON pt.oid = a.atttypid
        WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND pt.typname IN ('geometry', 'geography'))`;

    const [indexes, tableStats] = await Promise.all([
      adapter.executeQuery(indexQuery, indexParams),
      adapter.executeQuery(tableStatsQuery, indexParams),
    ]);

    const indexRows = indexes.rows ?? [];
    const tableRows = tableStats.rows ?? [];
    if (
      parsed.table !== undefined &&
      indexRows.length === 0 &&
      tableRows.length === 0
    ) {
      return await diagnoseMissingSpatialTable(
        adapter,
        schemaName,
        parsed.table,
      );
    }

    const nonce = createResponseFenceNonce();
    const recommendations = buildIndexRecommendations(indexRows, tableRows, nonce);
    return {
      success: true,
      spatialIndexes: indexRows.map((row) => fenceSpatialRow(row, nonce)),
      tableStats: tableRows.map((row) => fenceSpatialRow(row, nonce)),
      recommendations:
        recommendations.length > 0
          ? recommendations
          : indexRows.length === 0
            ? [
                "No spatial indexes found in this schema. Consider adding GiST indexes for spatial columns.",
              ]
            : ["All spatial indexes appear optimized"],
      tips: [
        "Use GiST indexes for general spatial queries",
        "Consider SP-GiST for point-only data",
        "CLUSTER table by spatial index for range queries",
        "Use BRIN indexes for very large, sorted spatial data",
      ],
    };
  } catch (error: unknown) {
    const table = isRecord(params) ? asOptionalString(params["table"]) : undefined;
    return formatHandlerErrorResponse(error, {
      tool: "pg_geo_index_optimize",
      ...(table !== undefined ? { table } : {}),
    });
  }
}

/**
 * Analyze and optimize spatial indexes
 */
export function createGeoIndexOptimizeTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_geo_index_optimize",
    description:
      "Analyze spatial indexes and provide optimization recommendations.",
    group: "postgis",
    inputSchema: GeoIndexOptimizeSchemaBase,
    outputSchema: GeoIndexOptimizeOutputSchema,
    annotations: readOnly("Geo Index Optimize"),
    icons: getToolIcons("postgis", readOnly("Geo Index Optimize")),
    handler: (params: unknown, _context: RequestContext) =>
      handleGeoIndexOptimize(adapter, params),
  };
}

// =============================================================================
// pg_geo_cluster
// =============================================================================

const MAX_GEO_CLUSTERS = 1_000;
const MAX_GEO_MIN_POINTS = 10_000;
const MAX_GEO_CLUSTER_LIMIT = 1_000;

async function resolveClusterFunction(
  adapter: PostgresAdapter,
  method: string,
  qualifiedTable: string,
  table: string,
  column: string,
  whereClause: string,
  numClusters: number | undefined,
  eps: number | undefined,
  minPoints: number | undefined,
): Promise<{
  clusterFunction: string;
  effectiveNumClusters: number;
  warning: string | undefined;
}> {
  const quotedCol = sanitizeIdentifier(column);
  if (method === "kmeans") {
    const requestedClusters = numClusters ?? 5;
    let effectiveNumClusters = requestedClusters;
    if (
      !Number.isSafeInteger(effectiveNumClusters) ||
      effectiveNumClusters <= 0 ||
      effectiveNumClusters > MAX_GEO_CLUSTERS
    ) {
      throw new ValidationError(
        `numClusters must be greater than 0 and at most ${String(MAX_GEO_CLUSTERS)} (received: ${String(effectiveNumClusters)}).`,
      );
    }
    const countResult = await executeReadOnlyQuery(
      adapter,
      `SELECT COUNT(*) as cnt FROM (SELECT 1 FROM ${qualifiedTable} ${whereClause} LIMIT ${String(effectiveNumClusters)}) t`,
    );
    const rowCount = Number(countResult.rows?.[0]?.["cnt"] ?? 0);
    if (rowCount === 0) {
      throw new QueryError(
        `No rows found in table ${table}${whereClause !== "" ? " matching filter" : ""}. K-Means requires at least 1 row.`,
      );
    }
    let warning: string | undefined;
    if (effectiveNumClusters > rowCount) {
      warning = `Requested ${String(requestedClusters)} clusters but only ${String(rowCount)} rows available. Using ${String(rowCount)} clusters instead.`;
      effectiveNumClusters = rowCount;
    }
    return {
      clusterFunction: `ST_ClusterKMeans(${quotedCol}, ${String(effectiveNumClusters)}) OVER ()`,
      effectiveNumClusters,
      warning,
    };
  }
  const effectiveEps = eps ?? 100;
  const effectiveMinPoints = minPoints ?? 3;
  if (!Number.isFinite(effectiveEps) || effectiveEps <= 0) {
    throw new ValidationError(
      `eps must be a positive number (received: ${String(effectiveEps)}). Use a value in meters, e.g., eps: 100 for 100m clustering radius.`,
    );
  }
  if (
    !Number.isSafeInteger(effectiveMinPoints) ||
    effectiveMinPoints <= 0 ||
    effectiveMinPoints > MAX_GEO_MIN_POINTS
  ) {
    throw new ValidationError(
      `minPoints must be an integer between 1 and ${String(MAX_GEO_MIN_POINTS)} (received: ${String(effectiveMinPoints)}).`,
    );
  }
  return {
    clusterFunction: `ST_ClusterDBSCAN(${quotedCol}, ${String(effectiveEps)}, ${String(effectiveMinPoints)}) OVER ()`,
    effectiveNumClusters: 0,
    warning: undefined,
  };
}

function buildDbscanHints(
  numClusters: number,
  noisePoints: number,
  totalPoints: number,
  eps: number,
  minPoints: number,
): string[] {
  const hints: string[] = [];
  if (numClusters === 1 && totalPoints > 1) {
    hints.push(
      `All ${String(totalPoints)} points formed a single cluster. Consider decreasing eps (currently ${String(eps)}m) to create more distinct clusters.`,
    );
  }
  if (noisePoints > 0 && noisePoints > totalPoints * 0.5) {
    hints.push(
      `${String(noisePoints)} of ${String(totalPoints)} points (${String(Math.round((noisePoints / totalPoints) * 100))}%) are noise. Consider increasing eps or decreasing minPoints (currently ${String(minPoints)}).`,
    );
  }
  if (numClusters === 0 && totalPoints > 0) {
    hints.push(
      `No clusters formed - all points are noise. Try increasing eps (currently ${String(eps)}m) or decreasing minPoints (currently ${String(minPoints)}).`,
    );
  }
  return hints;
}

function buildGeoClusterResponse(
  method: string,
  parsed: ReturnType<typeof GeoClusterSchema.parse>,
  effectiveLimit: number,
  effectiveNumClusters: number | undefined,
  warning: string | undefined,
  normalizedSummary: { num_clusters: number; noise_points: number; total_points: number },
  normalizedClusters: Record<string, unknown>[],
): Record<string, unknown> {
  const response: Record<string, unknown> = {
    success: true,
    method,
    parameters:
      method === "kmeans"
        ? { numClusters: effectiveNumClusters }
        : { eps: parsed.eps ?? 100, minPoints: parsed.minPoints ?? 3 },
    summary: normalizedSummary,
    clusters: normalizedClusters,
  };
  if (effectiveLimit > 0 && normalizedSummary.num_clusters > effectiveLimit) {
    response["truncated"] = true;
    response["limit"] = effectiveLimit;
    response["totalClusters"] = normalizedSummary.num_clusters;
  }
  if (warning !== undefined) {
    response["warning"] = warning;
    response["requestedClusters"] = parsed.numClusters ?? 5;
    response["actualClusters"] = effectiveNumClusters;
  }
  if (method === "dbscan") {
    const hints = buildDbscanHints(
      normalizedSummary.num_clusters, normalizedSummary.noise_points,
      normalizedSummary.total_points, parsed.eps ?? 100, parsed.minPoints ?? 3,
    );
    response["notes"] = "Noise points (cluster_id = NULL) are points not belonging to any cluster";
    if (hints.length > 0) response["hints"] = hints;
    response["parameterGuide"] = {
      eps: `Distance threshold in meters. Larger values group more distant points together.`,
      minPoints: `Minimum points required to form a cluster. Higher values create fewer, denser clusters.`,
    };
  } else {
    response["notes"] = "K-Means will always assign all points to a cluster";
  }
  return response;
}

async function handleGeoCluster(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = GeoClusterSchema.parse(params ?? {});
    const method = (parsed.method ?? "dbscan").toLowerCase();
    const schemaName = parsed.schema ?? "public";
    const qualifiedTable = sanitizeTableName(parsed.table, schemaName !== "public" ? schemaName : undefined);
    const whereClause = parsed.where !== undefined ? `WHERE ${sanitizeWhereClause(parsed.where)}` : "";
    const quotedCol = sanitizeIdentifier(parsed.column);
    const rawLimit = parsed.limit ?? 50;
    if (
      !Number.isSafeInteger(rawLimit) ||
      rawLimit < 0 ||
      rawLimit > MAX_GEO_CLUSTER_LIMIT
    ) {
      throw new ValidationError(
        `limit must be an integer between 0 and ${String(MAX_GEO_CLUSTER_LIMIT)}`,
      );
    }
    const effectiveLimit = rawLimit === 0 ? MAX_GEO_CLUSTER_LIMIT : rawLimit;
    const limitClause = `LIMIT ${String(effectiveLimit)}`;
    const { clusterFunction, effectiveNumClusters, warning } = await resolveClusterFunction(
      adapter, method, qualifiedTable, parsed.table, parsed.column,
      whereClause, parsed.numClusters, parsed.eps, parsed.minPoints,
    );
    const sql = `WITH clustered AS (SELECT ${quotedCol}, ${clusterFunction} as cluster_id FROM ${qualifiedTable} ${whereClause}),
      top_clusters AS (
        SELECT cluster_id, COUNT(*) as point_count
        FROM clustered WHERE cluster_id IS NOT NULL GROUP BY cluster_id ORDER BY point_count DESC ${limitClause}
      ),
      cluster_geoms AS (
        SELECT tc.cluster_id, tc.point_count, ST_Collect(cl.${quotedCol}) as geom_collection
        FROM top_clusters tc JOIN clustered cl ON cl.cluster_id = tc.cluster_id
        GROUP BY tc.cluster_id, tc.point_count
      ),
      cluster_rows AS (
        SELECT cluster_id, point_count, ST_AsGeoJSON(ST_Centroid(geom_collection)) as centroid,
               ST_AsGeoJSON(ST_ConvexHull(geom_collection)) as hull
        FROM cluster_geoms
      ),
      summary AS (
        SELECT COUNT(DISTINCT cluster_id) as num_clusters, COUNT(*) FILTER (WHERE cluster_id IS NULL) as noise_points, COUNT(*) as total_points FROM clustered
      )
      SELECT s.num_clusters, s.noise_points, s.total_points, c.cluster_id, c.point_count, c.centroid, c.hull
      FROM summary s LEFT JOIN cluster_rows c ON TRUE
      ORDER BY c.point_count DESC NULLS LAST`;
    const combinedResult = await executeReadOnlyQuery(adapter, sql);
    const allRows = combinedResult.rows ?? [];
    const rawSummary = allRows[0] ?? {};
    const clusterRows = allRows.filter((row) => row["cluster_id"] !== null && row["cluster_id"] !== undefined);
    return buildGeoClusterResponse(
      method, parsed, effectiveLimit, effectiveNumClusters, warning,
      {
        num_clusters: Number(rawSummary["num_clusters"] ?? 0),
        noise_points: Number(rawSummary["noise_points"] ?? 0),
        total_points: Number(rawSummary["total_points"] ?? 0),
      },
      clusterRows.map((row) => ({
        cluster_id: row["cluster_id"],
        point_count: Number(row["point_count"]),
        centroid: row["centroid"],
        hull: row["hull"],
      })),
    );
  } catch (error: unknown) {
    const table = isRecord(params) ? asOptionalString(params["table"]) : undefined;
    return formatHandlerErrorResponse(error, { tool: "pg_geo_cluster", ...(table !== undefined ? { table } : {}) });
  }
}

/**
 * Spatial clustering using ST_ClusterDBSCAN or ST_ClusterKMeans
 */
export function createGeoClusterTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_geo_cluster",
    description:
      "Perform spatial clustering using DBSCAN or K-Means. DBSCAN defaults: eps=100m, minPoints=3. K-Means default: numClusters=5 (provide explicit value for best results).",
    group: "postgis",
    inputSchema: GeoClusterSchemaBase, // Base schema for MCP visibility
    outputSchema: GeoClusterOutputSchema,
    annotations: readOnly("Geo Cluster"),
    icons: getToolIcons("postgis", readOnly("Geo Cluster")),
    handler: (params: unknown, _context: RequestContext) =>
      handleGeoCluster(adapter, params),
  };
}
