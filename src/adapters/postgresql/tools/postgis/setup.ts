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
import {
  GeometryColumnSchemaBase,
  GeometryColumnSchema,
  SpatialIndexSchemaBase,
  SpatialIndexSchema,
  // Output schemas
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
        // Check if PostGIS is already installed before attempting CREATE EXTENSION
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
      "Add a geometry column to a table. Returns alreadyExists: true if column exists.",
    group: "postgis",
    inputSchema: GeometryColumnSchemaBase, // Base schema for MCP visibility
    outputSchema: GeometryColumnOutputSchema,
    annotations: write("Add Geometry Column"),
    icons: getToolIcons("postgis", write("Add Geometry Column")),
    handler: (params: unknown, _context: RequestContext) =>
      handleGeometryColumn(adapter, params),
  };
}

async function handleGeometryColumn(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = GeometryColumnSchema.parse(params ?? {});
    const schemaName = parsed.schema ?? "public";
    const srid = parsed.srid ?? 4326;
    const geomType = parsed.type ?? "GEOMETRY";

    const checkResult = await adapter.executeQuery(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3`,
      [schemaName, parsed.table, parsed.column],
    );
    const columnExists =
      checkResult.rows !== undefined && checkResult.rows.length > 0;

    if (columnExists) {
      if (parsed.ifNotExists === true) {
        return {
          success: true,
          alreadyExists: true,
          table: parsed.table,
          column: parsed.column,
        };
      }
      return {
        success: false,
        error: `Column "${parsed.column}" already exists in table "${parsed.table}".`,
        table: parsed.table,
        column: parsed.column,
        code: "ALREADY_EXISTS",
        category: "validation",
        recoverable: false,
        suggestion:
          "Use ifNotExists: true to skip this error if the column already exists.",
      };
    }

    const tableCheckResult = await adapter.executeQuery(
      `SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2`,
      [schemaName, parsed.table],
    );
    if ((tableCheckResult.rows?.length ?? 0) === 0) {
      return {
        success: false,
        error: `Table "${parsed.table}" does not exist in schema "${schemaName}".`,
        table: parsed.table,
        schema: schemaName,
        code: "TABLE_NOT_FOUND",
        category: "query",
        suggestion: "Create the table first, then add the geometry column.",
        recoverable: false,
      };
    }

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
    inputSchema: SpatialIndexSchemaBase, // Base schema for MCP visibility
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
    const schemaName = schema ?? "public";
    const indexNameRaw =
      name ??
      makeBoundedCatalogIndexName(`idx_${table}_${column}_gist`, new Set());

    const tableCheckResult = await adapter.executeQuery(
      `SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2`,
      [schemaName, table],
    );
    if ((tableCheckResult.rows?.length ?? 0) === 0) {
      return {
        success: false,
        error: `Table "${table}" does not exist in schema "${schemaName}".`,
        table,
        schema: schemaName,
        code: "TABLE_NOT_FOUND",
        category: "query",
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

    const qualifiedTable = sanitizeTableName(
      table,
      schemaName !== "public" ? schemaName : undefined,
    );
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
