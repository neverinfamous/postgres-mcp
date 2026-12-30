/**
 * PostgreSQL PostGIS Extension Tools - Setup & DDL
 *
 * Extension enable, geometry column add, spatial index create.
 * 3 tools total.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { z } from "zod";
import { adminIdempotent, write } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  makeBoundedCatalogIndexName,
  sanitizeIdentifier,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import {
  asOptionalString,
  isRecord,
} from "../../../../utils/type-guards.js";
import { sanitizeLogText } from "../../../../utils/log-sanitizer.js";
import {
  GeometryColumnSchemaBase,
  GeometryColumnSchema,
  SpatialIndexSchemaBase,
  SpatialIndexSchema,
  PostgisCreateExtensionOutputSchema,
  GeometryColumnOutputSchema,
  SpatialIndexOutputSchema,
} from "../../schemas/index.js";

const EMPTY_SCHEMA_BASE = z.object({});
const EMPTY_STRICT_SCHEMA = z.object({}).strict();

export function createPostgisExtensionTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_postgis_create_extension",
    description: "Enable the PostGIS extension for geospatial operations.",
    group: "postgis",
    inputSchema: EMPTY_SCHEMA_BASE,
    outputSchema: PostgisCreateExtensionOutputSchema,
    annotations: adminIdempotent("Create PostGIS Extension"),
    icons: getToolIcons("postgis", adminIdempotent("Create PostGIS Extension")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        EMPTY_STRICT_SCHEMA.parse(params ?? {});
        const checkResult = await adapter.executeQuery(
          "SELECT 1 FROM pg_extension WHERE extname = 'postgis'",
        );
        const alreadyExists = (checkResult.rows?.length ?? 0) > 0;

        await adapter.executeQuery("CREATE EXTENSION IF NOT EXISTS postgis");

        if (alreadyExists) {
          return {
            success: true,
            message: "PostGIS extension already enabled",
            alreadyExists: true,
          };
        }
        return {
          success: true,
          message: "PostGIS extension enabled",
          alreadyExists: false,
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_postgis_create_extension",
        });
      }
    },
  };
}

export function createGeometryColumnTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_geometry_column",
    description:
      "Add a geometry column to a table. Returns alreadyExists: true when ifNotExists is true and the column exists.",
    group: "postgis",
    inputSchema: GeometryColumnSchemaBase,
    outputSchema: GeometryColumnOutputSchema,
    annotations: write("Add Geometry Column"),
    icons: getToolIcons("postgis", write("Add Geometry Column")),
    handler: (params: unknown, _context: RequestContext) =>
      handleGeometryColumn(adapter, params),
  };
}

async function checkGeometryColumnTarget(
  adapter: PostgresAdapter,
  table: string,
  column: string,
  schemaName: string,
  ifNotExists: boolean,
): Promise<Record<string, unknown> | null> {
  // [INVARIANT]: Inspect pg_class.relkind (not information_schema.columns) so views/sequences fail closed.
  const checkResult = await adapter.executeQuery(
    `SELECT
      c.relkind,
      EXISTS(
        SELECT 1 FROM pg_attribute a
        WHERE a.attrelid = c.oid
          AND a.attname = $3
          AND a.attnum > 0
          AND NOT a.attisdropped
      ) AS col_exists
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = $1 AND c.relname = $2`,
    [schemaName, table, column],
  );
  const row = checkResult.rows?.[0];
  if (row === undefined) {
    return {
      success: false,
      error: `Table "${sanitizeLogText(table)}" does not exist in schema "${sanitizeLogText(schemaName)}".`,
      table,
      schema: schemaName,
      code: "TABLE_NOT_FOUND",
      category: "resource",
      suggestion: "Create the table first, then add the geometry column.",
      recoverable: false,
    };
  }
  const relkind = row["relkind"];
  if (relkind !== "r" && relkind !== "p") {
    return {
      success: false,
      error: `Relation "${sanitizeLogText(table)}" in schema "${sanitizeLogText(schemaName)}" is not a table (relkind: ${sanitizeLogText(String(relkind))}).`,
      table,
      schema: schemaName,
      code: "INVALID_RELATION_TYPE",
      category: "validation",
      suggestion:
        "Target a regular or partitioned table rather than a view, sequence, or index.",
      recoverable: false,
    };
  }
  if (row["col_exists"] !== true) return null;
  if (ifNotExists) {
    return { success: true, alreadyExists: true, table, column };
  }
  return {
    success: false,
    error: `Column "${column}" already exists in table "${table}".`,
    table,
    column,
    code: "ALREADY_EXISTS",
    category: "validation",
    recoverable: false,
    suggestion:
      "Use ifNotExists: true to skip this error if the column already exists.",
  };
}

async function handleGeometryColumn(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = GeometryColumnSchema.parse(params ?? {});
    const schemaName =
      parsed.schema !== undefined && parsed.schema.trim() !== ""
        ? parsed.schema
        : "public";
    const srid = parsed.srid ?? 4326;
    const geomType = parsed.type ?? "GEOMETRY";

    const targetError = await checkGeometryColumnTarget(
      adapter,
      parsed.table,
      parsed.column,
      schemaName,
      parsed.ifNotExists === true,
    );
    if (targetError !== null) return targetError;

    await adapter.executeQuery(
      `SELECT AddGeometryColumn($1, $2, $3, $4, $5, 2)`,
      [schemaName, parsed.table, parsed.column, srid, geomType],
    );

    return {
      success: true,
      table: parsed.table,
      column: parsed.column,
      srid,
      type: geomType,
    };
  } catch (error: unknown) {
    const table = isRecord(params) ? asOptionalString(params["table"]) : undefined;
    return formatHandlerErrorResponse(error, {
      tool: "pg_geometry_column",
      ...(table !== undefined ? { table } : {}),
    });
  }
}

export function createSpatialIndexTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_spatial_index",
    description:
      "Create a GiST spatial index for geometry column. Uses IF NOT EXISTS to avoid errors on duplicate names.",
    group: "postgis",
    inputSchema: SpatialIndexSchemaBase,
    outputSchema: SpatialIndexOutputSchema,
    annotations: write("Create Spatial Index"),
    icons: getToolIcons("postgis", write("Create Spatial Index")),
    handler: (params: unknown, _context: RequestContext) =>
      handleSpatialIndex(adapter, params),
  };
}

async function checkSpatialIndexRelation(
  adapter: PostgresAdapter,
  schemaName: string,
  indexNameRaw: string,
): Promise<
  | { conflict: Record<string, unknown> }
  | { conflict: null; exists: boolean }
> {
  const checkResult = await adapter.executeQuery(
    `SELECT c.relkind
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1 AND c.relname = $2`,
    [schemaName, indexNameRaw],
  );
  const existingRelkind = checkResult.rows?.[0]?.["relkind"];
  if (
    existingRelkind !== undefined &&
    existingRelkind !== "i" &&
    existingRelkind !== "I"
  ) {
    const kindStr =
      typeof existingRelkind === "string" ? existingRelkind : "unknown";
    return {
      conflict: {
        success: false,
        error: `Relation "${indexNameRaw}" already exists in schema "${schemaName}" and is not an index (relkind=${kindStr}).`,
        code: "RELATION_CONFLICT",
        category: "query",
        suggestion: "Choose a different index name.",
        recoverable: false,
      },
    };
  }
  return {
    conflict: null,
    exists: existingRelkind === "i" || existingRelkind === "I",
  };
}

async function handleSpatialIndex(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const { table, column, name, ifNotExists, schema } =
      SpatialIndexSchema.parse(params);
    const schemaName =
      schema !== undefined && schema.trim() !== "" ? schema : "public";
    const indexNameRaw =
      name ??
      makeBoundedCatalogIndexName(`idx_${table}_${column}_gist`, new Set());

    const tableCheckResult = await adapter.executeQuery(
      `SELECT 1
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p')`,
      [schemaName, table],
    );
    if ((tableCheckResult.rows?.length ?? 0) === 0) {
      return {
        success: false,
        error: `Table "${sanitizeLogText(table)}" does not exist in schema "${sanitizeLogText(schemaName)}".`,
        table,
        schema: schemaName,
        code: "TABLE_NOT_FOUND",
        category: "resource",
        suggestion: "Create the table first, then add the spatial index.",
        recoverable: false,
      };
    }

    const indexCheck = await checkSpatialIndexRelation(
      adapter,
      schemaName,
      indexNameRaw,
    );
    if (indexCheck.conflict !== null) {
      return indexCheck.conflict;
    }
    const indexExists = indexCheck.exists;

    if (indexExists) {
      if (ifNotExists === true) {
        return {
          success: true,
          alreadyExists: true,
          index: indexNameRaw,
          table,
          column,
        };
      }
      return {
        success: true,
        alreadyExists: true,
        index: indexNameRaw,
        table,
        column,
        note: "Index already exists. Use ifNotExists: true to suppress this note.",
      };
    }

    const qualifiedTable = sanitizeTableName(table, schemaName);
    const columnName = sanitizeIdentifier(column);
    const indexName = sanitizeIdentifier(indexNameRaw);

    await adapter.executeQuery(
      `CREATE INDEX IF NOT EXISTS ${indexName} ON ${qualifiedTable} USING GIST (${columnName})`,
    );
    return { success: true, index: indexNameRaw, table, column };
  } catch (error: unknown) {
    const table = isRecord(params) ? asOptionalString(params["table"]) : undefined;
    return formatHandlerErrorResponse(error, {
      tool: "pg_spatial_index",
      ...(table !== undefined ? { table } : {}),
    });
  }
}
