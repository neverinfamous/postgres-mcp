/**
 * PostgreSQL Partitioning Tools - Management
 *
 * Partition management: list and create partition.
 * Re-exports createPartitionedTableTool from `./create-table.js`.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly, write } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  ValidationError,
  ResourceNotFoundError,
} from "../../../../types/index.js";
import { sanitizeTableName } from "../../../../utils/identifiers.js";
import { createResponseFenceNonce } from "../../../../utils/log-sanitizer.js";
import { assertSafeSqlFragment } from "../../../../utils/pg-sql-fragments.js";
import {
  fenceMetadataIdentifier,
  fenceMetadataSqlExpr,
} from "../../metadata-fencing.js";
import {
  CreatePartitionSchema,
  CreatePartitionSchemaBase,
  ListPartitionsSchema,
  ListPartitionsSchemaBase,
  ListPartitionsOutputSchema,
  CreatePartitionOutputSchema,
} from "../../schemas/index.js";

export { createPartitionedTableTool } from "./create-table.js";

/**
 * Parse schema.table format identifier.
 * [INVARIANT]: Falls back to `"public"` when `defaultSchema` is omitted/blank, and
 * throws `ValidationError` on malformed/multi-dot identifiers or conflicting explicit vs. embedded schemas.
 */
export function parseSchemaTable(
  identifier: string,
  defaultSchema?: string,
): { table: string; schema: string } {
  const trimmedDefault = defaultSchema?.trim();
  const hasExplicitDefault =
    trimmedDefault !== undefined && trimmedDefault !== "";
  const fallbackSchema = hasExplicitDefault ? trimmedDefault : "public";
  if (identifier.includes(".")) {
    const parts = identifier.split(".");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new ValidationError(
        `Invalid table identifier '${identifier}'. Expected 'table' or 'schema.table' with non-empty segments.`,
      );
    }
    const embeddedSchema = parts[0];
    const table = parts[1];
    if (hasExplicitDefault && embeddedSchema !== trimmedDefault) {
      throw new ValidationError(
        `Conflicting schema '${trimmedDefault}' and qualified table '${identifier}'.`,
      );
    }
    return { schema: embeddedSchema, table };
  }
  return { table: identifier, schema: fallbackSchema };
}

/**
 * Format bytes to human-readable string with consistent formatting
 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/**
 * Check table existence and partition status
 * Returns: 'partitioned' | 'not_partitioned' | 'not_found'
 */
export async function checkTablePartitionStatus(
  adapter: PostgresAdapter,
  table: string,
  schema: string,
): Promise<"partitioned" | "not_partitioned" | "not_found"> {
  const checkSql = `SELECT c.relkind FROM pg_class c
        JOIN pg_namespace n ON c.relnamespace = n.oid
        WHERE c.relname = $1 AND n.nspname = $2
        AND c.relkind IN ('r', 'p')`;
  const result = await adapter.executeQuery(checkSql, [table, schema]);

  const rows = result.rows ?? [];
  if (rows.length === 0) {
    return "not_found";
  }

  return rows[0]?.["relkind"] === "p" ? "partitioned" : "not_partitioned";
}

export function tableNotFoundResponse(
  message: string,
  tool: string,
  table: string,
  suggestion = "Verify the table name and schema using pg_list_tables.",
): Record<string, unknown> {
  return formatHandlerErrorResponse(
    new ResourceNotFoundError(message, undefined, {
      code: "TABLE_NOT_FOUND",
      suggestion,
    }),
    { tool, table },
  );
}

export function notPartitionedResponse(
  message: string,
  tool: string,
  table: string,
): Record<string, unknown> {
  return formatHandlerErrorResponse(new ValidationError(message), {
    tool,
    table,
  });
}

function fencePartitionListRows(
  rowsToReturn: Record<string, unknown>[],
): Record<string, unknown>[] {
  const nonce = createResponseFenceNonce();
  return rowsToReturn.map((row) => {
    const sizeBytes = Number(row["size_bytes"] ?? 0);
    const nextRow: Record<string, unknown> = {
      ...row,
      size_bytes: sizeBytes,
      size: formatBytes(sizeBytes),
    };
    if (typeof nextRow["partition_name"] === "string") {
      nextRow["partition_name"] = fenceMetadataIdentifier(nextRow["partition_name"], nonce);
    }
    if (typeof nextRow["parent_table"] === "string") {
      nextRow["parent_table"] = fenceMetadataIdentifier(nextRow["parent_table"], nonce);
    }
    if (typeof nextRow["bounds"] === "string") {
      nextRow["bounds"] = fenceMetadataSqlExpr(nextRow["bounds"], nonce);
    }
    return nextRow;
  });
}

async function handleListPartitions(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  let parsed: ReturnType<typeof ListPartitionsSchema.parse>;
  try {
    parsed = ListPartitionsSchema.parse(params);
  } catch (zodError: unknown) {
    return formatHandlerErrorResponse(zodError, {
      tool: "pg_list_partitions",
    });
  }

  try {
    const { table: resolvedTable, schema: schemaName } = parseSchemaTable(
      parsed.table ?? "",
      parsed.schema,
    );
    const tableStatus = await checkTablePartitionStatus(
      adapter,
      resolvedTable,
      schemaName,
    );
    if (tableStatus !== "partitioned") {
      return tableStatus === "not_found"
        ? tableNotFoundResponse(
            `Table "${schemaName}.${resolvedTable}" does not exist`,
            "pg_list_partitions",
            resolvedTable,
          )
        : notPartitionedResponse(
            `Table "${schemaName}.${resolvedTable}" exists but is not partitioned. Use pg_create_partitioned_table to create a partitioned table.`,
            "pg_list_partitions",
            resolvedTable,
          );
    }

    const limit = parsed.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) {
      return formatHandlerErrorResponse(
        new ValidationError("limit must be an integer between 1 and 10000"),
        { tool: "pg_list_partitions" },
      );
    }
    const limitClause = ` LIMIT ${String(limit + 1)}`;
    const sql = `WITH page AS (
      SELECT c.oid, c.relname, c.relpartbound
      FROM pg_class c JOIN pg_inherits i ON c.oid = i.inhrelid
      WHERE i.inhparent = (quote_ident($1) || '.' || quote_ident($2))::regclass
      ORDER BY c.relname${limitClause}
    )
    SELECT relname as partition_name, pg_get_expr(relpartbound, oid) as bounds,
           pg_table_size(oid) as size_bytes, $2 as parent_table
    FROM page ORDER BY relname`;

    const result = await adapter.executeQuery(sql, [schemaName, resolvedTable]);
    const allRows = result.rows ?? [];
    const truncated = allRows.length > limit;
    const rowsToReturn = truncated ? allRows.slice(0, limit) : allRows;

    const partitions = fencePartitionListRows(rowsToReturn);

    const response: Record<string, unknown> = {
      success: true,
      partitions,
      count: partitions.length,
      truncated,
    };

    if (truncated) {
      const countResult = await adapter.executeQuery(
        `SELECT COUNT(*) as total FROM pg_inherits WHERE inhparent = (quote_ident($1) || '.' || quote_ident($2))::regclass`,
        [schemaName, resolvedTable],
      );
      response["totalCount"] = Number(
        countResult.rows?.[0]?.["total"] ?? partitions.length,
      );
    }

    return response;
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_list_partitions",
    });
  }
}

export function createListPartitionsTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_list_partitions",
    description:
      "List all partitions of a partitioned table. Returns a validation error if table is not partitioned.",
    group: "partitioning",
    inputSchema: ListPartitionsSchemaBase,
    outputSchema: ListPartitionsOutputSchema,
    annotations: readOnly("List Partitions"),
    icons: getToolIcons("partitioning", readOnly("List Partitions")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleListPartitions(adapter, params),
  };
}

const VALID_SUBPARTITION_STRATEGIES = new Set(["RANGE", "LIST", "HASH"]);

function buildCreatePartitionSql(
  parentName: string,
  partitionName: string,
  forValues: string,
  subpartitionBy: string | undefined,
  subpartitionKey: string | undefined,
  ifNotExists: boolean | undefined,
): { sql: string; boundsDescription: string } {
  let sql = `CREATE TABLE ${ifNotExists === true ? "IF NOT EXISTS " : ""}${partitionName} PARTITION OF ${parentName}`;
  const isDefaultPartition =
    forValues === "__DEFAULT__" ||
    forValues.toUpperCase().trim() === "DEFAULT";

  let boundsDescription: string;
  if (isDefaultPartition) {
    sql += " DEFAULT";
    boundsDescription = "DEFAULT";
  } else {
    const safeForValues = assertSafeSqlFragment(forValues, "forValues", {
      allowNextval: false,
    });
    sql += ` FOR VALUES ${safeForValues}`;
    boundsDescription = safeForValues;
  }

  if (subpartitionBy !== undefined && subpartitionKey !== undefined) {
    const normalizedStrategy = subpartitionBy.trim().toUpperCase();
    if (!VALID_SUBPARTITION_STRATEGIES.has(normalizedStrategy)) {
      throw new ValidationError(
        `Invalid subpartitionBy "${subpartitionBy}". Allowed: RANGE, LIST, HASH`,
      );
    }
    const safeSubKey = assertSafeSqlFragment(subpartitionKey, "subpartitionKey", {
      allowNextval: false,
    });
    sql += ` PARTITION BY ${normalizedStrategy} (${safeSubKey})`;
  }

  return { sql, boundsDescription };
}

/**
 * [INVARIANT]: `ifNotExists` must verify both `pg_class.relkind` and `pg_inherits`
 * parent membership before executing partition DDL to prevent false success on
 * views, sequences, or unrelated tables.
 */
async function checkPartitionIfNotExists(
  adapter: PostgresAdapter,
  resolvedName: string,
  resolvedSchema: string,
  parentTable: string,
  parentSchema: string,
  subpartitionBy: string | undefined,
): Promise<boolean> {
  const existCheck = await adapter.executeQuery(
    `SELECT c.relkind,
            EXISTS (
              SELECT 1 FROM pg_catalog.pg_inherits i
              JOIN pg_catalog.pg_class p ON p.oid = i.inhparent
              JOIN pg_catalog.pg_namespace pn ON pn.oid = p.relnamespace
              WHERE i.inhrelid = c.oid
                AND p.relname = $3
                AND pn.nspname = $4
            ) AS is_child
     FROM pg_catalog.pg_class c
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relname = $1 AND n.nspname = $2`,
    [resolvedName, resolvedSchema, parentTable, parentSchema],
  );
  const existingRow = existCheck.rows?.[0];
  if (existingRow === undefined) return false;
  const expectedRelkind = subpartitionBy !== undefined ? "p" : "r";
  if (existingRow["relkind"] !== expectedRelkind || existingRow["is_child"] !== true) {
    throw new ValidationError(
      `Relation "${resolvedSchema}.${resolvedName}" already exists with incompatible type or parent`,
    );
  }
  return true;
}

async function handleCreatePartition(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  let parsed: ReturnType<typeof CreatePartitionSchema.parse>;
  try {
    parsed = CreatePartitionSchema.parse(params);
  } catch (zodError: unknown) {
    return formatHandlerErrorResponse(zodError, {
      tool: "pg_create_partition",
    });
  }

  const { parent, name, schema, forValues, subpartitionBy, subpartitionKey, ifNotExists } = parsed;
  const resolvedParent = parent ?? "";
  const resolvedName = name ?? "";
  if ((subpartitionBy !== undefined) !== (subpartitionKey !== undefined)) {
    const msg = subpartitionBy !== undefined ? "subpartitionKey is required when subpartitionBy is specified" : "subpartitionBy is required when subpartitionKey is specified";
    return formatHandlerErrorResponse(new ValidationError(msg), { tool: "pg_create_partition" });
  }
  try {
    // [INVARIANT]: Unqualified partition names inherit parsedParent.schema when schema is omitted/blank instead of parseSchemaTable's "public" default.
    const parsedParent = parseSchemaTable(resolvedParent, schema);
    const parentStatus = await checkTablePartitionStatus(adapter, parsedParent.table, parsedParent.schema);
    if (parentStatus === "not_found") {
      return tableNotFoundResponse(
        `Table "${parsedParent.schema}.${parsedParent.table}" does not exist`,
        "pg_create_partition",
        parsedParent.table,
      );
    }
    if (parentStatus === "not_partitioned") {
      return notPartitionedResponse(
        `Table "${parsedParent.schema}.${parsedParent.table}" exists but is not partitioned. Use pg_create_partitioned_table to create a partitioned table first.`,
        "pg_create_partition",
        parsedParent.table,
      );
    }
    const parsedPartition = parseSchemaTable(resolvedName, schema);
    const partitionTableName = parsedPartition.table;
    const partitionSchemaName = resolvedName.includes(".")
      ? parsedPartition.schema
      : schema !== undefined && schema.trim() !== ""
        ? schema.trim()
        : parsedParent.schema;
    const partitionName = sanitizeTableName(
      partitionTableName,
      partitionSchemaName,
    );
    const parentName = sanitizeTableName(parsedParent.table, parsedParent.schema);
    const { sql, boundsDescription } = buildCreatePartitionSql(
      parentName, partitionName, forValues ?? "", subpartitionBy, subpartitionKey, ifNotExists,
    );
    const partAlreadyExisted =
      ifNotExists === true
        ? await checkPartitionIfNotExists(
            adapter,
            partitionTableName,
            partitionSchemaName,
            parsedParent.table,
            parsedParent.schema,
            subpartitionBy,
          )
        : false;
    await adapter.executeQuery(sql);
    const result: Record<string, unknown> = {
      success: true,
      partition: `${partitionSchemaName}.${partitionTableName}`,
      parent: parsedParent.table,
      bounds: boundsDescription,
      ...(ifNotExists === true && { alreadyExists: partAlreadyExisted }),
    };
    if (subpartitionBy !== undefined) {
      result["subpartitionBy"] = subpartitionBy;
      result["subpartitionKey"] = subpartitionKey;
    }
    return result;
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_create_partition", table: resolvedName });
  }
}

export function createPartitionTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_create_partition",
    description:
      "Create a partition. Use subpartitionBy/subpartitionKey to make it sub-partitionable for multi-level partitioning.",
    group: "partitioning",
    inputSchema: CreatePartitionSchemaBase,
    outputSchema: CreatePartitionOutputSchema,
    annotations: write("Create Partition"),
    icons: getToolIcons("partitioning", write("Create Partition")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleCreatePartition(adapter, params),
  };
}
