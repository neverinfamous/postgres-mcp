/**
 * PostgreSQL ltree Extension Tools — Advanced Operations
 *
 * Contains 3 tool creators for pattern matching, column conversion,
 * and GiST index creation on ltree columns.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  type ToolDefinition,
  type RequestContext,
  ValidationError,
} from "../../../../types/index.js";
import { readOnly, write } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  asBoolean,
  asOptionalString,
  asString,
} from "../../../../utils/type-guards.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { createResponseFenceNonce } from "../../../../utils/log-sanitizer.js";
import { fenceMetadataIdentifier } from "../../metadata-fencing.js";
import {
  makeBoundedCatalogIndexName,
  sanitizeIdentifier,
  sanitizeIndexName,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import {
  LtreeMatchSchema,
  LtreeMatchSchemaBase,
  LtreeConvertColumnSchema,
  LtreeConvertColumnSchemaBase,
  LtreeIndexSchema,
  LtreeIndexSchemaBase,
  LtreeMatchOutputSchema,
  LtreeConvertColumnOutputSchema,
  LtreeCreateIndexOutputSchema,
} from "../../schemas/index.js";

export function getOperationsTools(adapter: PostgresAdapter): ToolDefinition[] {
  return [
    createLtreeMatchTool(adapter),
    createLtreeConvertColumnTool(adapter),
    createLtreeCreateIndexTool(adapter),
  ];
}

async function assertLtreeColumnExists(
  adapter: PostgresAdapter,
  schemaName: string,
  table: string,
  column: string,
  qualifiedTable: string,
): Promise<{ dataType: string; udtName: string }> {
  const colCheck = await adapter.executeQuery(
    `SELECT data_type, udt_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3`,
    [schemaName, table, column],
  );
  if (!colCheck.rows || colCheck.rows.length === 0) {
    const tableCheck = await adapter.executeQuery(
      `SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2`,
      [schemaName, table],
    );
    if (!tableCheck.rows || tableCheck.rows.length === 0) {
      throw new ValidationError(`Table ${qualifiedTable} does not exist.`, {
        table: qualifiedTable,
      });
    }
    throw new ValidationError(
      `Column "${column}" not found in table ${qualifiedTable}.`,
      { column, table: qualifiedTable },
    );
  }
  return {
    dataType: asString(colCheck.rows[0]?.["data_type"]),
    udtName: asString(colCheck.rows[0]?.["udt_name"]),
  };
}

async function assertColumnIsLtree(
  adapter: PostgresAdapter,
  schemaName: string,
  table: string,
  column: string,
  qualifiedTable: string,
): Promise<void> {
  const { udtName } = await assertLtreeColumnExists(
    adapter,
    schemaName,
    table,
    column,
    qualifiedTable,
  );
  if (udtName !== "ltree") {
    throw new ValidationError(
      `Column "${column}" is not an ltree type (found: ${udtName}). Use an ltree column or convert with pg_ltree_convert_column.`,
      { foundType: udtName, column },
    );
  }
}

function createLtreeMatchTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_ltree_match",
    description: "Match ltree paths using lquery pattern syntax.",
    group: "ltree",
    inputSchema: LtreeMatchSchemaBase,
    outputSchema: LtreeMatchOutputSchema,
    annotations: readOnly("Ltree Match"),
    icons: getToolIcons("ltree", readOnly("Ltree Match")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { table, column, pattern, schema, limit } =
          LtreeMatchSchema.parse(params);

        const schemaName = schema !== undefined && schema.trim() !== "" ? schema.trim() : "public";
        const qualifiedTable = sanitizeTableName(table, schemaName);
        const quotedCol = sanitizeIdentifier(column);
        const limitClause = `LIMIT ${String(limit)}`;

        await assertColumnIsLtree(
          adapter,
          schemaName,
          table,
          column,
          qualifiedTable,
        );

        const countSelect = ", COUNT(*) OVER () as _total_count";
        const sql = `SELECT *, nlevel(${quotedCol}) as depth${countSelect} FROM ${qualifiedTable} WHERE ${quotedCol} ~ $1::lquery ORDER BY ${quotedCol} ${limitClause}`;
        const result = await adapter.executeQuery(sql, [pattern]);
        const rawRows = result.rows ?? [];
        const totalCount =
          rawRows.length > 0
            ? Number(rawRows[0]?.["_total_count"] ?? rawRows.length)
            : 0;
        const rows = rawRows.map(({ _total_count, ...rest }) => rest);
        const resultCount = rows.length;
        const response: Record<string, unknown> = {
          success: true,
          pattern,
          count: resultCount,
        };

        if (resultCount > 0) {
          response["rows"] = rows;
        }

        response["truncated"] = resultCount < totalCount;
        response["totalCount"] = totalCount;

        return response;
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_ltree_match",
        });
      }
    },
  };
}

async function assertNoDependentViews(
  adapter: PostgresAdapter,
  schemaName: string,
  table: string,
  column: string,
): Promise<void> {
  const depCheck = await adapter.executeQuery(
    `
    SELECT DISTINCT
      c.relname as dependent_view,
      n.nspname as view_schema
    FROM pg_depend d
    JOIN pg_rewrite r ON d.objid = r.oid
    JOIN pg_class c ON r.ev_class = c.oid
    JOIN pg_namespace n ON c.relnamespace = n.oid
    JOIN pg_class t ON d.refobjid = t.oid
    JOIN pg_namespace tn ON t.relnamespace = tn.oid
    JOIN pg_attribute a ON d.refobjid = a.attrelid AND d.refobjsubid = a.attnum
    WHERE c.relkind IN ('v', 'm')
      AND tn.nspname = $1
      AND t.relname = $2
      AND a.attname = $3
    `,
    [schemaName, table, column],
  );

  const dependentViews = depCheck.rows ?? [];
  if (dependentViews.length > 0) {
    throw new ValidationError(
      "Column has dependent views that must be dropped before conversion",
      {
        dependentViews: dependentViews.map(
          (v) => `${asString(v["view_schema"])}.${asString(v["dependent_view"])}`,
        ),
        hint: "Drop the listed views, run this conversion, then recreate the views. PostgreSQL cannot ALTER COLUMN TYPE when views depend on it.",
      },
    );
  }
}

async function handleLtreeConvertColumn(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  const { table, column, schema } = LtreeConvertColumnSchema.parse(params);
  const schemaName =
    schema !== undefined && schema.trim() !== "" ? schema : "public";
  const qualifiedTable = sanitizeTableName(table, schemaName);
  const quotedCol = sanitizeIdentifier(column);

  const extCheck = await adapter.executeQuery(`
    SELECT EXISTS(
      SELECT 1 FROM pg_extension WHERE extname = 'ltree'
    ) as installed
  `);
  const hasExt = asBoolean(extCheck.rows?.[0]?.["installed"]);
  if (!hasExt) {
    throw new ValidationError(
      "ltree extension is not installed. Run pg_ltree_create_extension first.",
      { extension: "ltree" },
    );
  }

  const { dataType, udtName } = await assertLtreeColumnExists(
    adapter,
    schemaName,
    table,
    column,
    qualifiedTable,
  );
  const currentType = dataType === "USER-DEFINED" ? udtName : dataType;

  if (udtName === "ltree") {
    return {
      success: true,
      message: `Column ${column} is already ltree`,
      table: qualifiedTable,
      previousType: "ltree",
      wasAlreadyLtree: true,
    };
  }

  const allowedTypes = [
    "text",
    "varchar",
    "character varying",
    "character",
    "bpchar",
  ];
  const normalizedType = dataType.toLowerCase();
  if (!allowedTypes.includes(normalizedType)) {
    throw new ValidationError(
      `Cannot convert column "${column}" of type "${currentType}" to ltree. Only text-based columns can be converted.`,
      {
        currentType,
        allowedTypes,
        suggestion:
          "Create a new TEXT column with ltree-formatted paths, then convert that column.",
      },
    );
  }

  await assertNoDependentViews(adapter, schemaName, table, column);

  await adapter.executeQuery(
    `ALTER TABLE ${qualifiedTable} ALTER COLUMN ${quotedCol} TYPE ltree USING ${quotedCol}::ltree`,
  );
  return {
    success: true,
    message: `Column ${column} converted to ltree`,
    table: qualifiedTable,
    previousType: currentType,
  };
}

function createLtreeConvertColumnTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_ltree_convert_column",
    description:
      "Convert an existing TEXT column to LTREE type. Note: If views depend on this column, you must drop and recreate them manually before conversion.",
    group: "ltree",
    inputSchema: LtreeConvertColumnSchemaBase,
    outputSchema: LtreeConvertColumnOutputSchema,
    annotations: write("Convert to Ltree"),
    icons: getToolIcons("ltree", write("Convert to Ltree")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        return await handleLtreeConvertColumn(adapter, params);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_ltree_convert_column",
        });
      }
    },
  };
}

function resolveExistingLtreeIndex(
  existingRel: Record<string, unknown> | undefined,
  semanticRows: Record<string, unknown>[] | undefined,
  schemaName: string,
  idxName: string,
  qualifiedTable: string,
  column: string,
): Record<string, unknown> | null {
  if (existingRel !== undefined) {
    const relkind = asOptionalString(existingRel["relkind"]) ?? "unknown";
    if (relkind !== "i" && relkind !== "I") {
      return {
        success: false,
        error: `Relation "${idxName}" in schema "${schemaName}" already exists with incompatible type (relkind='${relkind}').`,
        code: "RELATION_CONFLICT",
        category: "validation",
        recoverable: false,
        suggestion:
          "Choose a different index name or drop the conflicting relation.",
      };
    }
    return {
      success: true,
      message: `Index ${idxName} already exists`,
      indexName: idxName,
      table: qualifiedTable,
      column,
      indexType: "gist",
      alreadyExists: true,
    };
  }
  if (semanticRows && semanticRows.length > 0) {
    const existingName = fenceMetadataIdentifier(
      asString(semanticRows[0]?.["indexname"]),
      createResponseFenceNonce(),
    );
    return {
      success: true,
      message: `GiST index already exists on column "${column}" as "${existingName}"`,
      indexName: existingName,
      table: qualifiedTable,
      column,
      indexType: "gist",
      alreadyExists: true,
    };
  }
  return null;
}

async function handleLtreeCreateIndex(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  const { table, column, indexName, schema } = LtreeIndexSchema.parse(params);
  const schemaName =
    schema !== undefined && schema.trim() !== "" ? schema : "public";
  const qualifiedTable = sanitizeTableName(table, schemaName);
  const quotedCol = sanitizeIdentifier(column);
  const idxName =
    indexName ??
    makeBoundedCatalogIndexName(`idx_${table}_${column}_ltree`, new Set());
  const quotedIdxName = sanitizeIndexName(idxName);

  await assertColumnIsLtree(adapter, schemaName, table, column, qualifiedTable);

  const [idxCheck, semanticCheck] = await Promise.all([
    // [INVARIANT]: Inspect pg_class.relkind (not relkind IN ('i','I')) so non-index collisions fail closed.
    adapter.executeQuery(
      `SELECT c.relkind
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname = $2
       LIMIT 1`,
      [schemaName, idxName],
    ),
    adapter.executeQuery(
      `SELECT ic.relname AS indexname
       FROM pg_index ix
       JOIN pg_class tc ON tc.oid = ix.indrelid
       JOIN pg_namespace ns ON ns.oid = tc.relnamespace
       JOIN pg_class ic ON ic.oid = ix.indexrelid
       JOIN pg_am am ON am.oid = ic.relam
       JOIN pg_attribute a ON a.attrelid = tc.oid AND a.attnum = ix.indkey[0]
       WHERE ns.nspname = $1 AND tc.relname = $2
         AND am.amname = 'gist'
         AND ix.indisvalid
         AND ix.indnkeyatts = 1
         AND ix.indnatts = 1
         AND ix.indpred IS NULL
         AND ix.indexprs IS NULL
         AND a.attname = $3`,
      [schemaName, table, column],
    ),
  ]);
  const existing = resolveExistingLtreeIndex(
    idxCheck.rows?.[0],
    semanticCheck.rows,
    schemaName,
    idxName,
    qualifiedTable,
    column,
  );
  if (existing !== null) return existing;

  await adapter.executeQuery(
    `CREATE INDEX ${quotedIdxName} ON ${qualifiedTable} USING GIST (${quotedCol})`,
  );
  return {
    success: true,
    message: `GiST index created`,
    indexName: idxName,
    table: qualifiedTable,
    column,
    indexType: "gist",
  };
}

function createLtreeCreateIndexTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_ltree_create_index",
    description:
      "Create a GiST index on an ltree column for efficient tree queries.",
    group: "ltree",
    inputSchema: LtreeIndexSchemaBase,
    outputSchema: LtreeCreateIndexOutputSchema,
    annotations: write("Create Ltree Index"),
    icons: getToolIcons("ltree", write("Create Ltree Index")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        return await handleLtreeCreateIndex(adapter, params);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_ltree_create_index",
        });
      }
    },
  };
}
