/**
 * PostgreSQL PostGIS Extension Tools - Intersection & Bounding Box Queries
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  type ToolDefinition,
  type RequestContext,
  QueryError,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  quoteCatalogIdentifier,
  sanitizeIdentifier,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import { asOptionalString, isRecord } from "../../../../utils/type-guards.js";
import {
  IntersectionSchemaBase,
  IntersectionSchema,
  BoundingBoxSchemaBase,
  BoundingBoxSchema,
  IntersectionOutputSchema,
  BoundingBoxOutputSchema,
} from "../../schemas/index.js";

/** Safely extract optional `table` string from raw tool params for error context. */
export function getOptionalTable(params: unknown): string | undefined {
  return isRecord(params) ? asOptionalString(params["table"]) : undefined;
}

/** Query non-geometry columns for a table to avoid returning raw WKB. */
export async function getNonGeomColumns(
  adapter: PostgresAdapter,
  schemaName: string,
  table: string,
): Promise<string> {
  const colResult = await adapter.executeQuery(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = $2
     AND udt_name NOT IN ('geometry', 'geography')
     ORDER BY ordinal_position`,
    [schemaName, table],
  );
  return (colResult.rows ?? [])
    .map((row) => quoteCatalogIdentifier(String(row["column_name"])))
    .join(", ");
}

async function resolveGeometryExpr(
  adapter: PostgresAdapter,
  schemaName: string,
  table: string,
  column: string,
  geometry: string,
  explicitSrid: number | undefined,
): Promise<{ geomExpr: string; srid: number | undefined }> {
  const isGeoJson = geometry.trim().startsWith("{");
  let srid = explicitSrid;
  if (!isGeoJson && srid === undefined) {
    const sridResult = await adapter.executeQuery(
      `SELECT srid FROM geometry_columns
       WHERE f_table_schema = $1 AND f_table_name = $2 AND f_geometry_column = $3
       UNION
       SELECT srid FROM geography_columns
       WHERE f_table_schema = $1 AND f_table_name = $2 AND f_geography_column = $3
       LIMIT 1`,
      [schemaName, table, column],
    );
    const sridValue = sridResult.rows?.[0]?.["srid"];
    if (sridValue !== undefined && sridValue !== null) {
      srid = Number(sridValue);
    }
  }
  const geomExpr = isGeoJson
    ? `ST_GeomFromGeoJSON($1)`
    : srid !== undefined
      ? `ST_SetSRID(ST_GeomFromText($1), ${String(srid)})`
      : `ST_GeomFromText($1)`;
  return { geomExpr, srid };
}

async function handleIntersection(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = IntersectionSchema.parse(params ?? {});
    const schemaName = parsed.schema ?? "public";
    const qualifiedTable = sanitizeTableName(
      parsed.table,
      schemaName !== "public" ? schemaName : undefined,
    );
    const columnName = sanitizeIdentifier(parsed.column);

    const hasExplicitSelect =
      parsed.select !== undefined && parsed.select.length > 0;
    const [nonGeomCols, { geomExpr, srid }] = await Promise.all([
      hasExplicitSelect
        ? Promise.resolve("")
        : getNonGeomColumns(adapter, schemaName, parsed.table),
      resolveGeometryExpr(
        adapter,
        schemaName,
        parsed.table,
        parsed.column,
        parsed.geometry,
        parsed.srid,
      ),
    ]);
    const selectCols = hasExplicitSelect
      ? (parsed.select ?? []).map((c) => sanitizeIdentifier(c)).join(", ")
      : nonGeomCols.length > 0
        ? `${nonGeomCols}, ST_AsText(${columnName}) as geometry_text`
        : `ST_AsText(${columnName}) as geometry_text`;

    const effectiveLimit = parsed.limit ?? 10;
    const limitClause =
      effectiveLimit > 0 ? ` LIMIT ${String(effectiveLimit)}` : "";
    const fetchLimitClause =
      effectiveLimit > 0 ? `LIMIT ${String(effectiveLimit + 1)}` : limitClause;
    const result = await adapter.executeQuery(
      `SELECT ${selectCols}
       FROM ${qualifiedTable}
       WHERE ST_Intersects(${columnName}, ${geomExpr})
       ${fetchLimitClause}`,
      [parsed.geometry],
    );
    const rawRows = result.rows ?? [];
    const hasMore = effectiveLimit > 0 && rawRows.length > effectiveLimit;
    const intersecting = hasMore ? rawRows.slice(0, effectiveLimit) : rawRows;

    const response: Record<string, unknown> = {
      success: true,
      intersecting,
      count: intersecting.length,
      sridUsed: srid ?? "none (explicit SRID in geometry or GeoJSON)",
    };

    if (hasMore) {
      const countResult = await adapter.executeQuery(
        `SELECT COUNT(*) as cnt FROM ${qualifiedTable} WHERE ST_Intersects(${columnName}, ${geomExpr})`,
        [parsed.geometry],
      );
      const totalCount = Number(countResult.rows?.[0]?.["cnt"] ?? 0);
      response["truncated"] = true;
      response["totalCount"] = totalCount;
      response["limit"] = effectiveLimit;
    }
    return response;
  } catch (error: unknown) {
    const table = getOptionalTable(params);
    return formatHandlerErrorResponse(error, {
      tool: "pg_intersection",
      ...(table !== undefined ? { table } : {}),
    });
  }
}

export function createIntersectionTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_intersection",
    description:
      "Find geometries that intersect with a given geometry. Auto-detects SRID from target column if not specified. Default limit: 10 rows.",
    group: "postgis",
    inputSchema: IntersectionSchemaBase,
    outputSchema: IntersectionOutputSchema,
    annotations: readOnly("Intersection Search"),
    icons: getToolIcons("postgis", readOnly("Intersection Search")),
    handler: (params: unknown, _context: RequestContext) =>
      handleIntersection(adapter, params),
  };
}

function normalizeBounds(
  minLng: number,
  maxLng: number,
  minLat: number,
  maxLat: number,
): {
  actualMinLng: number;
  actualMaxLng: number;
  actualMinLat: number;
  actualMaxLat: number;
  corrections: string[];
} {
  const corrections: string[] = [];
  let actualMinLng = minLng;
  let actualMaxLng = maxLng;
  let actualMinLat = minLat;
  let actualMaxLat = maxLat;
  if (actualMinLng > actualMaxLng) {
    [actualMinLng, actualMaxLng] = [actualMaxLng, actualMinLng];
    corrections.push("minLng/maxLng were swapped");
  }
  if (actualMinLat > actualMaxLat) {
    [actualMinLat, actualMaxLat] = [actualMaxLat, actualMinLat];
    corrections.push("minLat/maxLat were swapped");
  }
  return { actualMinLng, actualMaxLng, actualMinLat, actualMaxLat, corrections };
}

async function handleBoundingBox(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = BoundingBoxSchema.parse(params ?? {});
    const schemaName = parsed.schema ?? "public";
    const qualifiedTable = sanitizeTableName(
      parsed.table,
      schemaName !== "public" ? schemaName : undefined,
    );
    const columnName = sanitizeIdentifier(parsed.column);

    let selectCols: string;
    if (parsed.select !== undefined && parsed.select.length > 0) {
      selectCols = parsed.select.map((c) => sanitizeIdentifier(c)).join(", ");
    } else {
      selectCols = await getNonGeomColumns(adapter, schemaName, parsed.table);
      if (selectCols.length === 0) {
        const existsCheck = await adapter.executeQuery(
          `SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2`,
          [schemaName, parsed.table],
        );
        if ((existsCheck.rows?.length ?? 0) === 0) {
          throw new QueryError(
            `Table "${parsed.table}" does not exist in schema "${schemaName}". Use pg_list_tables to see available tables.`,
          );
        }
      }
    }

    const { actualMinLng, actualMaxLng, actualMinLat, actualMaxLat, corrections } =
      normalizeBounds(
        Number(parsed.minLng),
        Number(parsed.maxLng),
        Number(parsed.minLat),
        Number(parsed.maxLat),
      );
    const effectiveLimit = parsed.limit ?? 10;
    const limitClause =
      effectiveLimit > 0 ? ` LIMIT ${String(effectiveLimit)}` : "";
    const boundsArgs = [actualMinLng, actualMinLat, actualMaxLng, actualMaxLat];

    const fetchLimitClause =
      effectiveLimit > 0 ? `LIMIT ${String(effectiveLimit + 1)}` : limitClause;
    const selectPrefix = selectCols.length > 0 ? `${selectCols}, ` : "";
    const result = await adapter.executeQuery(
      `SELECT ${selectPrefix}ST_AsText(${columnName}) as geometry_text
       FROM ${qualifiedTable}
       WHERE ${columnName} && ST_MakeEnvelope($1, $2, $3, $4, 4326)
       ${fetchLimitClause}`,
      boundsArgs,
    );
    const rawRows = result.rows ?? [];
    const hasMore = effectiveLimit > 0 && rawRows.length > effectiveLimit;
    const rows = hasMore ? rawRows.slice(0, effectiveLimit) : rawRows;

    const response: Record<string, unknown> = {
      success: true,
      rows,
      count: rows.length,
    };

    if (hasMore) {
      const countResult = await adapter.executeQuery(
        `SELECT COUNT(*) as cnt FROM ${qualifiedTable} WHERE ${columnName} && ST_MakeEnvelope($1, $2, $3, $4, 4326)`,
        boundsArgs,
      );
      const totalCount = Number(countResult.rows?.[0]?.["cnt"] ?? 0);
      response["truncated"] = true;
      response["totalCount"] = totalCount;
      response["limit"] = effectiveLimit;
    }
    if (corrections.length > 0) {
      response["note"] = `Auto-corrected: ${corrections.join(", ")}`;
    }
    return response;
  } catch (error: unknown) {
    const table = getOptionalTable(params);
    return formatHandlerErrorResponse(error, {
      tool: "pg_bounding_box",
      ...(table !== undefined ? { table } : {}),
    });
  }
}

export function createBoundingBoxTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_bounding_box",
    description:
      "Find geometries within a bounding box. Swapped min/max values are auto-corrected. Default limit: 10 rows.",
    group: "postgis",
    inputSchema: BoundingBoxSchemaBase,
    outputSchema: BoundingBoxOutputSchema,
    annotations: readOnly("Bounding Box Search"),
    icons: getToolIcons("postgis", readOnly("Bounding Box Search")),
    handler: (params: unknown, _context: RequestContext) =>
      handleBoundingBox(adapter, params),
  };
}
