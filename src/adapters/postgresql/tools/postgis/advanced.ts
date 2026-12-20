/**
 * PostgreSQL PostGIS Extension Tools - Advanced Operations
 *
 * Coordinate tools: geocode and geo_transform.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  ValidationError,
  type ToolDefinition,
  type RequestContext,
  type ErrorResponse,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { asOptionalString, isRecord } from "../../../../utils/type-guards.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { executeReadOnlyQuery } from "../core/read-only-query.js";
import {
  quoteCatalogIdentifier,
  sanitizeIdentifier,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import { sanitizeWhereClause } from "../../../../utils/where-clause.js";
import {
  GeocodeSchemaBase,
  GeocodeSchema,
  GeoTransformSchemaBase,
  GeoTransformSchema,
  // Output schemas
  GeocodeOutputSchema,
  GeoTransformOutputSchema,
} from "../../schemas/index.js";

export function createGeocodeTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_geocode",
    description:
      "Create a point geometry from latitude/longitude coordinates. The SRID parameter sets output metadata only; input coordinates are always WGS84 lat/lng.",
    group: "postgis",
    inputSchema: GeocodeSchemaBase, // Base schema for MCP visibility
    outputSchema: GeocodeOutputSchema,
    annotations: readOnly("Geocode"),
    icons: getToolIcons("postgis", readOnly("Geocode")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = GeocodeSchema.parse(params ?? {});
        const srid = parsed.srid ?? 4326;

        const sql = `SELECT
                        ST_AsGeoJSON(ST_SetSRID(ST_MakePoint($1, $2), $3)) as geojson,
                        ST_AsText(ST_SetSRID(ST_MakePoint($1, $2), $3)) as wkt`;

        const result = await adapter.executeQuery(sql, [
          parsed.lng,
          parsed.lat,
          srid,
        ]);

        // Add note about SRID for non-4326 cases
        const row = result.rows?.[0];
        if (row === undefined) {
          return { success: true };
        }
        const response: Record<string, unknown> = { success: true, ...row };
        if (srid !== 4326) {
          response["note"] =
            `Coordinates are WGS84 lat/lng with SRID ${String(srid)} metadata. Use pg_geo_transform to convert to target CRS.`;
        }
        return response;
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, { tool: "pg_geocode" });
      }
    },
  };
}

async function resolveFromSrid(
  adapter: PostgresAdapter,
  schemaName: string,
  table: string,
  column: string,
  explicitSrid: number,
): Promise<{ ok: true; srid: number } | { ok: false; response: Record<string, unknown> }> {
  if (explicitSrid !== 0) {
    return { ok: true, srid: explicitSrid };
  }
  const tableCheckResult = await adapter.executeQuery(
    `SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2`,
    [schemaName, table],
  );
  if ((tableCheckResult.rows?.length ?? 0) === 0) {
    return {
      ok: false,
      response: {
        success: false,
        error: `Table "${schemaName}.${table}" does not exist. Use pg_list_tables to see available tables.`,
        code: "TABLE_NOT_FOUND",
        category: "resource",
        suggestion: "Use pg_list_tables to see available tables.",
        recoverable: false,
      },
    };
  }
  const sridQuery = `
    SELECT srid FROM geometry_columns
    WHERE f_table_schema = $1 AND f_table_name = $2 AND f_geometry_column = $3
    UNION
    SELECT srid FROM geography_columns
    WHERE f_table_schema = $1 AND f_table_name = $2 AND f_geography_column = $3
    LIMIT 1
  `;
  const sridResult = await adapter.executeQuery(sridQuery, [
    schemaName,
    table,
    column,
  ]);
  const sridValue = sridResult.rows?.[0]?.["srid"];
  if (sridValue !== undefined && sridValue !== null) {
    return { ok: true, srid: Number(sridValue) };
  }
  return {
    ok: false,
    response: {
      success: false,
      error: `Could not auto-detect SRID for column "${column}" on table "${table}". Provide fromSrid (or sourceSrid) explicitly.`,
      code: "VALIDATION_ERROR",
      category: "validation",
      suggestion: `Use fromSrid: 4326 for WGS84/GPS coordinates, or fromSrid: 3857 for Web Mercator`,
      recoverable: true,
    },
  };
}

function validateGeoTransformBounds(
  fromSrid: number,
  toSrid: number,
  limit: number | undefined,
): number {
  if (!Number.isSafeInteger(fromSrid) || !Number.isSafeInteger(toSrid)) {
    throw new ValidationError("fromSrid and toSrid must be integers");
  }
  const MAX_GEO_TRANSFORM_LIMIT = 1_000;
  const rawLimit = limit ?? 10;
  if (
    !Number.isSafeInteger(rawLimit) ||
    rawLimit < 0 ||
    rawLimit > MAX_GEO_TRANSFORM_LIMIT
  ) {
    throw new ValidationError(
      `limit must be an integer between 0 and ${String(MAX_GEO_TRANSFORM_LIMIT)}`,
    );
  }
  return rawLimit === 0 ? MAX_GEO_TRANSFORM_LIMIT : rawLimit;
}

async function handleGeoTransform(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown> | ErrorResponse> {
  try {
    const parsed = GeoTransformSchema.parse(params ?? {});
    const schemaName = parsed.schema ?? "public";
    const qualifiedTable = sanitizeTableName(
      parsed.table,
      schemaName !== "public" ? schemaName : undefined,
    );
    const columnName = sanitizeIdentifier(parsed.column);

    const [sridRes, colResult] = await Promise.all([
      resolveFromSrid(
        adapter,
        schemaName,
        parsed.table,
        parsed.column,
        parsed.fromSrid,
      ),
      adapter.executeQuery(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = $2
         AND udt_name NOT IN ('geometry', 'geography')
         ORDER BY ordinal_position`,
        [schemaName, parsed.table],
      ),
    ]);
    if (!sridRes.ok) {
      return sridRes.response;
    }
    const fromSrid = sridRes.srid;

    const whereClause =
      parsed.where !== undefined
        ? `WHERE ${sanitizeWhereClause(parsed.where)}`
        : "";
    const effectiveLimit = validateGeoTransformBounds(fromSrid, parsed.toSrid, parsed.limit);
    const limitClause =
      effectiveLimit > 0 ? `LIMIT ${String(effectiveLimit)}` : "";

    const nonGeomCols = (colResult.rows ?? [])
      .map((row) => quoteCatalogIdentifier(String(row["column_name"])))
      .join(", ");

    const transformExpr = `ST_AsGeoJSON(ST_Transform(ST_SetSRID(${columnName}, ${String(fromSrid)}), ${String(parsed.toSrid)})) as transformed_geojson, ${String(parsed.toSrid)} as output_srid`;
    const selectCols =
      nonGeomCols.length > 0 ? `${nonGeomCols}, ${transformExpr}` : transformExpr;
    const fetchLimitClause =
      effectiveLimit > 0 ? `LIMIT ${String(effectiveLimit + 1)}` : limitClause;
    const sql = `SELECT ${selectCols} FROM ${qualifiedTable} ${whereClause} ${fetchLimitClause}`;
    const result = await executeReadOnlyQuery(adapter, sql);
    const rawRows = result.rows ?? [];
    const hasMore = effectiveLimit > 0 && rawRows.length > effectiveLimit;
    const rows = hasMore ? rawRows.slice(0, effectiveLimit) : rawRows;

    const response: Record<string, unknown> = {
      success: true,
      rows,
      count: rows.length,
      fromSrid,
      toSrid: parsed.toSrid,
      ...(parsed.fromSrid === 0 && { autoDetectedSrid: true }),
    };

    if (hasMore) {
      const countResult = await executeReadOnlyQuery(
        adapter,
        `SELECT COUNT(*) as cnt FROM ${qualifiedTable} ${whereClause}`,
      );
      const totalCount = Number(countResult.rows?.[0]?.["cnt"] ?? 0);
      response["truncated"] = true;
      response["totalCount"] = totalCount;
      response["limit"] = effectiveLimit;
    }

    return response;
  } catch (error: unknown) {
    const table = isRecord(params) ? asOptionalString(params["table"]) : undefined;
    return formatHandlerErrorResponse(error, {
      tool: "pg_geo_transform",
      ...(table !== undefined ? { table } : {}),
    });
  }
}

/**
 * Transform geometry between coordinate systems
 */
export function createGeoTransformTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_geo_transform",
    description:
      "Transform geometry from one spatial reference system (SRID) to another.",
    group: "postgis",
    inputSchema: GeoTransformSchemaBase, // Base schema for MCP visibility
    outputSchema: GeoTransformOutputSchema,
    annotations: readOnly("Transform Geometry"),
    icons: getToolIcons("postgis", readOnly("Transform Geometry")),
    handler: (params: unknown, _context: RequestContext) =>
      handleGeoTransform(adapter, params),
  };
}
