/**
 * PostgreSQL Core Tools - Table Operations
 *
 * Table listing, description, creation, and deletion tools.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly, write, destructive } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  asOptionalString,
  asString,
  isRecord,
} from "../../../../utils/type-guards.js";
import { formatHandlerErrorResponse } from "./error-helpers.js";
import {
  fenceTableCommentList,
  fenceTableInfo,
} from "../../metadata-fencing.js";
import { ValidationError } from "../../../../types/index.js";
import { sanitizeTableName } from "../../../../utils/identifiers.js";
import { buildCreateTableColumnDefs } from "./table-ddl-builders.js";
import {
  ListTablesSchemaBase,
  ListTablesSchema,
  DescribeTableSchemaBase,
  DescribeTableSchema,
  CreateTableSchemaBase,
  CreateTableSchema,
  DropTableSchemaBase,
  DropTableSchema,
} from "../../schemas/index.js";
import {
  TableListOutputSchema,
  TableDescribeOutputSchema,
  TableOperationOutputSchema,
} from "./schemas/index.js";

// [BOUNDARY]: Hard egress ceiling for pg_list_tables when limit is 0 (matches resolveIndexLimit/resolveCatalogLimit).
const MAX_LIST_TABLES_LIMIT = 10_000;

/**
 * List all tables in the database
 */
export function createListTablesTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_list_tables",
    description:
      "List all tables, views, and materialized views with metadata. Use limit to restrict results.",
    group: "core",
    inputSchema: ListTablesSchemaBase,
    outputSchema: TableListOutputSchema,
    annotations: readOnly("List Tables"),
    icons: getToolIcons("core", readOnly("List Tables")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { schema, limit, exclude } = ListTablesSchema.parse(params);

        let tables = await adapter.listTables();

        if (schema) {
          tables = tables.filter((t) => t.schema === schema);
          if (tables.length === 0) {
            const schemaCheck = await adapter.executeQuery(
              `SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = $1`,
              [schema],
            );
            if (!schemaCheck.rows || schemaCheck.rows.length === 0) {
              throw new Error(`schema "${schema}" does not exist`);
            }
          }
        }

        if (exclude !== undefined && exclude.length > 0) {
          const excludeSet = new Set(exclude);
          tables = tables.filter((t) => !excludeSet.has(t.schema ?? ""));
        }

        // totalCount reflects filtered results (after schema/exclude), before limit
        const totalCount = tables.length;

        // Apply default limit of 20 if not specified; limit: 0 caps at MAX_LIST_TABLES_LIMIT
        const effectiveLimit =
          limit === 0 ? MAX_LIST_TABLES_LIMIT : (limit ?? 20);
        const truncated = tables.length > effectiveLimit;
        if (truncated) {
          tables = tables.slice(0, effectiveLimit);
        }

        const fencedTables = fenceTableCommentList(tables);

        return {
          tables: fencedTables,
          count: fencedTables.length,
          totalCount,
          ...(truncated && {
            truncated: true,
            hint: `Showing ${String(effectiveLimit)} of ${String(totalCount)} tables. Use 'limit' to see more, 'schema' to filter, or 'exclude' to hide extension schemas.`,
          }),
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, { tool: "pg_list_tables" });
      }
    },
  };
}

/**
 * Describe a table's structure
 */
export function createDescribeTableTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_describe_table",
    description:
      "Get detailed table structure including columns, types, and constraints. For tables/views only, not sequences.",
    group: "core",
    inputSchema: DescribeTableSchemaBase, // Base schema for MCP visibility (table, tableName, or name alias)
    outputSchema: TableDescribeOutputSchema,
    annotations: readOnly("Describe Table"),
    icons: getToolIcons("core", readOnly("Describe Table")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { table, schema } = DescribeTableSchema.parse(params);
        const schemaName =
          schema !== undefined && schema.trim() !== "" ? schema : "public";

        if (
          typeof adapter.isTableCached === "function" &&
          adapter.isTableCached(table, schemaName)
        ) {
          return fenceTableInfo(await adapter.describeTable(table, schemaName));
        }

        // Check object type first to give better error messages for non-tables
        const typeCheck = await adapter.executeQuery(
          `
                SELECT c.relkind
                FROM pg_catalog.pg_class c
                LEFT JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                WHERE c.relname = $1 AND n.nspname = $2
            `,
          [table, schemaName],
        );

        if (!typeCheck.rows || typeCheck.rows.length === 0) {
          throw new Error(`relation "${table}" does not exist`);
        }

        const relkind = asString(typeCheck.rows[0]?.["relkind"]);

        if (relkind === "S") {
          throw new Error(
            `'${schemaName}.${table}' is a sequence, not a table. Use pg_read_query with "SELECT * FROM ${sanitizeTableName(table, schemaName)}" to see sequence state, or pg_list_objects to discover objects.`,
          );
        }

        // Only allow tables, views, materialized views, foreign tables, partitioned tables
        const validKinds = ["r", "v", "m", "f", "p"];
        if (!validKinds.includes(relkind)) {
          const kindNames = new Map<string, string>([
            ["i", "index"],
            ["I", "partitioned index"],
            ["t", "TOAST table"],
            ["c", "composite type"],
          ]);
          const typeName = kindNames.get(relkind) ?? `unknown type (${relkind})`;
          throw new Error(
            `'${schemaName}.${table}' is a ${typeName}, not a table. Use pg_list_objects to discover database objects.`,
          );
        }

        return fenceTableInfo(await adapter.describeTable(table, schemaName));
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, { tool: "pg_describe_table" });
      }
    },
  };
}

async function handleCreateTable(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  const { name, schema, columns, primaryKey, constraints, ifNotExists } =
    CreateTableSchema.parse(params);
  const schemaName = schema !== undefined && schema.trim() !== "" ? schema : "public";
  const targetTable = sanitizeTableName(name, schemaName);
  const ifNotExistsClause = ifNotExists ? "IF NOT EXISTS " : "";

  if (ifNotExists === true) {
    // [INVARIANT]: Check pg_class.relkind so a conflicting sequence/view/index never silently no-ops.
    const checkResult = await adapter.executeQuery(
      `SELECT c.relkind FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2`,
      [schemaName, name],
    );
    const existingRow = checkResult.rows?.[0];
    if (existingRow !== undefined) {
      const relkind = asOptionalString(existingRow["relkind"]);
      if (relkind !== "r" && relkind !== "p") {
        throw new ValidationError(
          `Cannot create table '${schemaName}.${name}': relation already exists with incompatible type (relkind='${relkind ?? "unknown"}').`,
        );
      }
      return {
        success: true,
        table: `${schemaName}.${name}`,
        ifNotExists: true,
        alreadyExists: true,
        message: `Table ${name} already exists`,
      };
    }
  }

  const { columnDefs, isCompositePK, pkNames } = buildCreateTableColumnDefs(
    columns,
    primaryKey,
    constraints,
  );
  const sql = `CREATE TABLE ${ifNotExistsClause}${targetTable} (\n  ${columnDefs.join(",\n  ")}\n)`;
  await adapter.executeQuery(sql);
  adapter.invalidateTableCache(name, schemaName);

  return {
    success: true,
    table: `${schemaName}.${name}`,
    sql,
    ...(isCompositePK && { compositePrimaryKey: pkNames }),
  };
}

/**
 * Create a new table
 */
export function createCreateTableTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_create_table",
    description:
      "Create a new table with specified columns and constraints. Supports composite primary keys and table-level constraints.",
    group: "core",
    inputSchema: CreateTableSchemaBase,
    outputSchema: TableOperationOutputSchema,
    annotations: write("Create Table"),
    icons: getToolIcons("core", write("Create Table")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        return await handleCreateTable(adapter, params);
      } catch (error: unknown) {
        const rawTable = isRecord(params)
          ? (asOptionalString(params["table"]) ??
            asOptionalString(params["tableName"]) ??
            asOptionalString(params["name"]))
          : undefined;
        const rawSchema = isRecord(params)
          ? asOptionalString(params["schema"])
          : undefined;
        return formatHandlerErrorResponse(error, {
          tool: "pg_create_table",
          ...(rawTable !== undefined && { table: rawTable }),
          ...(rawSchema !== undefined && { schema: rawSchema }),
        });
      }
    },
  };
}

/**
 * Drop a table
 */
export function createDropTableTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_drop_table",
    description: "Drop a table from the database.",
    group: "core",
    inputSchema: DropTableSchemaBase,
    outputSchema: TableOperationOutputSchema,
    annotations: destructive("Drop Table"),
    icons: getToolIcons("core", destructive("Drop Table")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { table, schema, ifExists, cascade } =
          DropTableSchema.parse(params);

        const schemaName = schema !== undefined && schema.trim() !== "" ? schema : "public";
        const targetTable = sanitizeTableName(table, schemaName);
        const ifExistsClause = ifExists ? "IF EXISTS " : "";
        const cascadeClause = cascade ? " CASCADE" : "";

        // Check if table exists before dropping (for existed property)
        const existsCheck = await adapter.executeQuery(
          `SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p')`,
          [schemaName, table],
        );
        const existed = (existsCheck.rows?.length ?? 0) > 0;

        const sql = `DROP TABLE ${ifExistsClause}${targetTable}${cascadeClause}`;

        await adapter.executeQuery(sql);

        adapter.invalidateTableCache(table, schemaName);

        return {
          success: true,
          dropped: `${schemaName}.${table}`,
          existed,
        };
      } catch (error: unknown) {
        const rawTable = isRecord(params)
          ? (asOptionalString(params["table"]) ??
            asOptionalString(params["tableName"]) ??
            asOptionalString(params["name"]))
          : undefined;
        const rawSchema = isRecord(params)
          ? asOptionalString(params["schema"])
          : undefined;
        return formatHandlerErrorResponse(error, {
          tool: "pg_drop_table",
          ...(rawTable !== undefined && { table: rawTable }),
          ...(rawSchema !== undefined && { schema: rawSchema }),
        });
      }
    },
  };
}
