/**
 * PostgreSQL PostGIS Extension Tools - Spatial Queries
 *
 * Read-only spatial query tools: point-in-polygon, distance, buffer (plus intersection and bounding-box re-exported from `./query-bounds.ts`).
 * 3 local tools + 2 re-exports.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  type ToolDefinition,
  type RequestContext,
  ValidationError,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { executeReadOnlyQuery } from "../core/read-only-query.js";
import {
  quoteCatalogIdentifier,
  sanitizeIdentifier,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import { sanitizeWhereClause } from "../../../../utils/where-clause.js";
import { asOptionalString } from "../../../../utils/type-guards.js";
import { sanitizeLogText } from "../../../../utils/log-sanitizer.js";
import {
  GeometryDistanceSchemaBase,
  GeometryDistanceSchema,
  PointInPolygonSchemaBase,
  PointInPolygonSchema,
  BufferSchemaBase,
  BufferSchema,
  PointInPolygonOutputSchema,
  DistanceOutputSchema,
  BufferOutputSchema,
} from "../../schemas/index.js";
import {
  getOptionalTable,
  getNonGeomColumns,
  createIntersectionTool,
  createBoundingBoxTool,
} from "./query-bounds.js";

export { createIntersectionTool, createBoundingBoxTool };

async function handlePointInPolygon(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const { table, column, point, limit, schema } = PointInPolygonSchema.parse(
      params ?? {},
    );
    const schemaName = schema !== undefined && schema.trim() !== "" ? schema.trim() : "public";
    const tableName = sanitizeTableName(table, schemaName);
    const columnName = sanitizeIdentifier(column);

    const [typeResult, nonGeomCols] = await Promise.all([
      adapter.executeQuery(
        `SELECT GeometryType(${columnName}) as geom_type FROM ${tableName} WHERE ${columnName} IS NOT NULL LIMIT 1`,
      ),
      getNonGeomColumns(adapter, schemaName, table),
    ]);
    const geomType = asOptionalString(typeResult.rows?.[0]?.["geom_type"]);
    const isPolygonType = geomType?.toUpperCase().includes("POLYGON") ?? false;
    const selectCols =
      nonGeomCols.length > 0
        ? `${nonGeomCols}, ST_AsText(${columnName}) as geometry_text`
        : `ST_AsText(${columnName}) as geometry_text`;

    const rawLimit = limit ?? 10;
    if (
      !Number.isSafeInteger(rawLimit) ||
      rawLimit < 0 ||
      rawLimit > 1_000
    ) {
      throw new ValidationError("limit must be an integer between 0 and 1000");
    }
    const effectiveLimit = rawLimit === 0 ? 1_000 : rawLimit;
    const limitClause = ` LIMIT ${String(effectiveLimit + 1)}`;
    const result = await adapter.executeQuery(
      `SELECT ${selectCols}
       FROM ${tableName}
       WHERE ST_Contains(${columnName}, ST_SetSRID(ST_MakePoint($1, $2), 4326))
       ${limitClause}`,
      [point.lng, point.lat],
    );

    const allRows = result.rows ?? [];
    const isTruncated = effectiveLimit > 0 && allRows.length > effectiveLimit;
    const rows = isTruncated ? allRows.slice(0, effectiveLimit) : allRows;
    const response: Record<string, unknown> = {
      success: true,
      containingPolygons: rows,
      count: rows.length,
    };

    if (isTruncated) {
      const countResult = await adapter.executeQuery(
        `SELECT COUNT(*) as cnt FROM ${tableName} WHERE ST_Contains(${columnName}, ST_SetSRID(ST_MakePoint($1, $2), 4326))`,
        [point.lng, point.lat],
      );
      const totalCount = Number(countResult.rows?.[0]?.["cnt"] ?? 0);
      response["truncated"] = true;
      response["totalCount"] = totalCount;
      response["limit"] = effectiveLimit;
    }

    if (!isPolygonType && geomType !== undefined) {
      response["warning"] =
        `Column "${column}" contains ${geomType} geometries, not polygons. ST_Contains requires polygons to produce meaningful results.`;
    }
    return response;
  } catch (error: unknown) {
    const table = getOptionalTable(params);
    return formatHandlerErrorResponse(error, {
      tool: "pg_point_in_polygon",
      ...(table !== undefined ? { table } : {}),
    });
  }
}

export function createPointInPolygonTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_point_in_polygon",
    description:
      "Check if a point is within any polygon in a table. The geometry column should contain POLYGON or MULTIPOLYGON geometries. Default limit: 10 rows.",
    group: "postgis",
    inputSchema: PointInPolygonSchemaBase,
    outputSchema: PointInPolygonOutputSchema,
    annotations: readOnly("Point in Polygon"),
    icons: getToolIcons("postgis", readOnly("Point in Polygon")),
    handler: (params: unknown, _context: RequestContext) =>
      handlePointInPolygon(adapter, params),
  };
}

async function detectGeometryAndNonGeomColumns(
  adapter: PostgresAdapter,
  schemaName: string,
  table: string,
): Promise<
  | { ok: true; columnName: string; nonGeomCols: string }
  | { ok: false; response: Record<string, unknown> }
> {
  const colsResult = await adapter.executeQuery(
    `SELECT column_name, udt_name FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = $2
     ORDER BY ordinal_position`,
    [schemaName, table],
  );
  const cols = colsResult.rows ?? [];
  if (cols.length === 0) {
    const tableCheckResult = await adapter.executeQuery(
      `SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2`,
      [schemaName, table],
    );
    if ((tableCheckResult.rows?.length ?? 0) === 0) {
      return {
        ok: false,
        response: {
          success: false,
          error: `Table "${sanitizeLogText(schemaName)}.${sanitizeLogText(table)}" does not exist.`,
          code: "TABLE_NOT_FOUND",
          category: "resource",
          suggestion: "Use pg_list_tables to see available tables.",
          recoverable: false,
        },
      };
    }
  }
  const geoCols: string[] = [];
  const nonGeomNames: string[] = [];
  for (const row of cols) {
    const name = asOptionalString(row["column_name"]);
    if (!name) continue;
    const udt = asOptionalString(row["udt_name"]);
    if (udt === "geometry" || udt === "geography") {
      geoCols.push(name);
    } else {
      nonGeomNames.push(quoteCatalogIdentifier(name));
    }
  }
  if (geoCols.length === 0) {
    throw new ValidationError(
      `No geometry/geography column found in table '${table}'. Add a geometry column or specify 'column' explicitly.`,
    );
  }
  if (geoCols.length > 1) {
    throw new ValidationError(
      `Multiple geometry columns found in table '${table}'. Please specify 'column' explicitly.`,
    );
  }
  const detectedCol = geoCols[0] ?? "";
  return {
    ok: true,
    columnName: sanitizeIdentifier(detectedCol),
    nonGeomCols: nonGeomNames.join(", "),
  };
}

async function handleDistance(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const { table, column, point, limit, maxDistance, schema } =
      GeometryDistanceSchema.parse(params);
    const schemaName = schema !== undefined && schema.trim() !== "" ? schema.trim() : "public";
    const tableName = sanitizeTableName(table, schemaName);
    const limitVal = limit ?? 10;
    if (!Number.isSafeInteger(limitVal) || limitVal <= 0 || limitVal > 1_000) {
      throw new ValidationError("limit must be an integer between 1 and 1000");
    }
    if (
      maxDistance !== undefined &&
      (!Number.isFinite(maxDistance) || maxDistance < 0)
    ) {
      throw new ValidationError("maxDistance must be a non-negative finite number");
    }
    let columnName = column ? sanitizeIdentifier(column) : "";
    let nonGeomCols: string;
    if (!columnName) {
      const detected = await detectGeometryAndNonGeomColumns(
        adapter,
        schemaName,
        table,
      );
      if (!detected.ok) {
        return detected.response;
      }
      columnName = detected.columnName;
      nonGeomCols = detected.nonGeomCols;
    } else {
      nonGeomCols = await getNonGeomColumns(adapter, schemaName, table);
    }
    const pointExpr = `ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography`;
    const dwithinWhere =
      maxDistance !== undefined
        ? `WHERE ST_DWithin(${columnName}::geography, ${pointExpr}, ${String(maxDistance)})`
        : "";
    const outerCols =
      nonGeomCols.length > 0
        ? `${nonGeomCols}, ST_AsText(${columnName}) as geometry_text, distance_meters`
        : `ST_AsText(${columnName}) as geometry_text, distance_meters`;
    const innerCols =
      nonGeomCols.length > 0
        ? `${nonGeomCols}, ${columnName}, ST_Distance(${columnName}::geography, ${pointExpr}) as distance_meters`
        : `${columnName}, ST_Distance(${columnName}::geography, ${pointExpr}) as distance_meters`;

    const result = await executeReadOnlyQuery(
      adapter,
      `WITH top_rows AS (
         SELECT ${innerCols}
         FROM ${tableName}
         ${dwithinWhere}
         ORDER BY ${columnName}::geography <-> ${pointExpr}
         LIMIT ${String(limitVal)}
       )
       SELECT ${outerCols} FROM top_rows ORDER BY distance_meters`,
      [point.lng, point.lat],
    );
    return {
      success: true,
      rows: result.rows,
      count: result.rows?.length ?? 0,
    };
  } catch (error: unknown) {
    const table = getOptionalTable(params);
    return formatHandlerErrorResponse(error, {
      tool: "pg_distance",
      ...(table !== undefined ? { table } : {}),
    });
  }
}

export function createDistanceTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_distance",
    description:
      "Find nearby geometries within a distance from a point. Output distance_meters is always in meters; unit parameter only affects the filter threshold.",
    group: "postgis",
    inputSchema: GeometryDistanceSchemaBase,
    outputSchema: DistanceOutputSchema,
    annotations: readOnly("Distance Search"),
    icons: getToolIcons("postgis", readOnly("Distance Search")),
    handler: (params: unknown, _context: RequestContext) =>
      handleDistance(adapter, params),
  };
}

async function handleBuffer(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = BufferSchema.parse(params ?? {});
    const whereClause =
      parsed.where !== undefined
        ? ` WHERE ${sanitizeWhereClause(parsed.where)}`
        : "";
    const schemaName = parsed.schema !== undefined && parsed.schema.trim() !== "" ? parsed.schema.trim() : "public";
    const qualifiedTable = sanitizeTableName(parsed.table, schemaName);
    const columnName = sanitizeIdentifier(parsed.column);
    const rawLimit = parsed.limit ?? 10;
    if (
      !Number.isSafeInteger(rawLimit) ||
      rawLimit < 0 ||
      rawLimit > 1_000
    ) {
      throw new ValidationError("limit must be an integer between 0 and 1000");
    }
    const effectiveLimit = rawLimit === 0 ? 1_000 : rawLimit;
    const nonGeomCols = await getNonGeomColumns(
      adapter,
      schemaName,
      parsed.table,
    );
    const effectiveSimplify = parsed.simplify ?? 10;
    if (!Number.isFinite(effectiveSimplify) || effectiveSimplify < 0) {
      throw new ValidationError("simplify must be a non-negative finite number");
    }
    let bufferExpr = `ST_Buffer(${columnName}::geography, $1)::geometry`;
    if (effectiveSimplify > 0) {
      // Convert simplify tolerance from meters to approximate degrees for SRID 4326 geometry
      const simplifyDegrees = effectiveSimplify / 111000;
      bufferExpr = `ST_SimplifyPreserveTopology(${bufferExpr}, ${String(simplifyDegrees)})`;
    }
    const selectCols =
      nonGeomCols.length > 0
        ? `${nonGeomCols}, ST_AsGeoJSON(${bufferExpr}) as buffer_geojson`
        : `ST_AsGeoJSON(${bufferExpr}) as buffer_geojson`;
    const limitClause = ` LIMIT ${String(effectiveLimit + 1)}`;
    const result = await executeReadOnlyQuery(
      adapter,
      `SELECT ${selectCols} FROM ${qualifiedTable}${whereClause}${limitClause}`,
      [parsed.distance],
    );
    const allRows = result.rows ?? [];
    const isTruncated = effectiveLimit > 0 && allRows.length > effectiveLimit;
    const rows = isTruncated ? allRows.slice(0, effectiveLimit) : allRows;
    const response: Record<string, unknown> = {
      success: true,
      rows,
    };
    if (isTruncated) {
      const countResult = await executeReadOnlyQuery(
        adapter,
        `SELECT COUNT(*) as cnt FROM ${qualifiedTable}${whereClause}`,
      );
      const totalCount = Number(countResult.rows?.[0]?.["cnt"] ?? 0);
      response["truncated"] = true;
      response["totalCount"] = totalCount;
      response["limit"] = effectiveLimit;
    }
    if (effectiveSimplify > 0) {
      response["simplified"] = true;
      response["simplifyTolerance"] = effectiveSimplify;
    }
    return response;
  } catch (error: unknown) {
    const table = getOptionalTable(params);
    return formatHandlerErrorResponse(error, {
      tool: "pg_buffer",
      ...(table !== undefined ? { table } : {}),
    });
  }
}

export function createBufferTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_buffer",
    description:
      "Create a buffer zone around geometries. Default limit: 10 rows, default simplify: 10m (set simplify: 0 to disable). Simplification reduces polygon point count for LLM-friendly payloads.",
    group: "postgis",
    inputSchema: BufferSchemaBase,
    outputSchema: BufferOutputSchema,
    annotations: readOnly("Buffer Zone"),
    icons: getToolIcons("postgis", readOnly("Buffer Zone")),
    handler: (params: unknown, _context: RequestContext) =>
      handleBuffer(adapter, params),
  };
}
