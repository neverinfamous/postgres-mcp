/**
 * PostgreSQL Partitioning Tools - Info
 *
 * Partition info, attach, and detach operations.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly, write, destructive } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { ValidationError } from "../../../../types/index.js";
import { sanitizeTableName } from "../../../../utils/identifiers.js";
import { createResponseFenceNonce } from "../../../../utils/log-sanitizer.js";
import { assertSafeSqlFragment } from "../../../../utils/pg-sql-fragments.js";
import {
  fenceMetadataIdentifier,
  fenceMetadataSqlExpr,
} from "../../metadata-fencing.js";
import {
  DetachPartitionSchema,
  DetachPartitionSchemaBase,
  AttachPartitionSchema,
  AttachPartitionSchemaBase,
  PartitionInfoSchemaBase,
  PartitionInfoSchema,
  DetachPartitionOutputSchema,
  AttachPartitionOutputSchema,
  PartitionInfoOutputSchema,
} from "../../schemas/index.js";
import {
  parseSchemaTable,
  formatBytes,
  checkTablePartitionStatus,
  tableNotFoundResponse,
  notPartitionedResponse,
} from "./management.js";

async function checkParentPartitioned(
  adapter: PostgresAdapter,
  parent: string,
  schema: string | undefined,
  tool: string,
): Promise<Record<string, unknown> | null> {
  const parsedParent = parseSchemaTable(parent, schema);
  const parentStatus = await checkTablePartitionStatus(
    adapter,
    parsedParent.table,
    parsedParent.schema,
  );
  if (parentStatus === "not_found") {
    return tableNotFoundResponse(
      `Table "${parsedParent.schema}.${parsedParent.table}" does not exist`,
      tool,
      parsedParent.table,
    );
  }
  if (parentStatus === "not_partitioned") {
    return notPartitionedResponse(
      `Table "${parsedParent.schema}.${parsedParent.table}" exists but is not partitioned`,
      tool,
      parsedParent.table,
    );
  }
  return null;
}

// [INVARIANT]: Unqualified partition inherits parsedParent.schema when schema is omitted/blank instead of parseSchemaTable's "public" default.
function resolvePartitionSchema(
  resolvedPartition: string,
  parsedPartitionSchema: string,
  parsedParentSchema: string,
  schema: string | undefined,
): string {
  if (resolvedPartition.includes(".")) return parsedPartitionSchema;
  return schema !== undefined && schema.trim() !== ""
    ? schema.trim()
    : parsedParentSchema;
}

async function handleAttachPartition(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  let partitionTableForError: string | undefined;
  try {
    const parsed = AttachPartitionSchema.parse(params);
    const { parent, partition, forValues, schema } = parsed;
    const resolvedParent = parent ?? "";
    const resolvedPartition = partition ?? "";
    const resolvedForValues = forValues ?? "";

    const parentErr = await checkParentPartitioned(
      adapter,
      resolvedParent,
      schema,
      "pg_attach_partition",
    );
    if (parentErr !== null) return parentErr;

    const parsedParent = parseSchemaTable(resolvedParent, schema);
    const parsedPartition = parseSchemaTable(resolvedPartition, schema);
    partitionTableForError = parsedPartition.table;
    const resolvedPartitionSchema = resolvePartitionSchema(
      resolvedPartition,
      parsedPartition.schema,
      parsedParent.schema,
      schema,
    );

    const partCheckResult = await adapter.executeQuery(
      `SELECT 1 FROM pg_class c JOIN pg_namespace n ON c.relnamespace = n.oid WHERE c.relname = $1 AND n.nspname = $2 AND c.relkind IN ('r', 'p')`,
      [parsedPartition.table, resolvedPartitionSchema],
    );
    if ((partCheckResult.rows ?? []).length === 0) {
      return tableNotFoundResponse(
        `Partition table "${resolvedPartitionSchema}.${parsedPartition.table}" does not exist`,
        "pg_attach_partition",
        parsedPartition.table,
        "Verify the partition table name and schema using pg_list_tables.",
      );
    }

    const parentName = sanitizeTableName(parsedParent.table, parsedParent.schema);
    const partitionName = sanitizeTableName(
      parsedPartition.table,
      resolvedPartitionSchema,
    );

    const isDefaultPartition =
      resolvedForValues === "__DEFAULT__" ||
      resolvedForValues.toUpperCase().trim() === "DEFAULT";
    const safeForValues = isDefaultPartition
      ? "DEFAULT"
      : assertSafeSqlFragment(resolvedForValues, "forValues", {
          allowNextval: false,
        });
    const sql = isDefaultPartition
      ? `ALTER TABLE ${parentName} ATTACH PARTITION ${partitionName} DEFAULT`
      : `ALTER TABLE ${parentName} ATTACH PARTITION ${partitionName} FOR VALUES ${safeForValues}`;
    const boundsDescription = isDefaultPartition ? "DEFAULT" : safeForValues;

    await adapter.executeQuery(sql);
    return {
      success: true,
      parent: parsedParent.table,
      partition: parsedPartition.table,
      bounds: boundsDescription,
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_attach_partition",
      ...(partitionTableForError !== undefined
        ? { table: partitionTableForError }
        : {}),
    });
  }
}

export function createAttachPartitionTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_attach_partition",
    description: "Attach an existing table as a partition.",
    group: "partitioning",
    inputSchema: AttachPartitionSchemaBase,
    outputSchema: AttachPartitionOutputSchema,
    annotations: write("Attach Partition"),
    icons: getToolIcons("partitioning", write("Attach Partition")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleAttachPartition(adapter, params),
  };
}

async function verifyPartitionMembership(
  adapter: PostgresAdapter,
  partitionTable: string,
  partitionSchema: string,
  parentTable: string,
  parentSchema: string,
): Promise<boolean> {
  const membershipSql = `
    SELECT 1 FROM pg_inherits i
    JOIN pg_class child ON child.oid = i.inhrelid
    JOIN pg_namespace child_ns ON child_ns.oid = child.relnamespace
    JOIN pg_class parent_rel ON parent_rel.oid = i.inhparent
    JOIN pg_namespace parent_ns ON parent_ns.oid = parent_rel.relnamespace
    WHERE child.relname = $1 AND child_ns.nspname = $2
      AND parent_rel.relname = $3 AND parent_ns.nspname = $4
  `;
  const membershipResult = await adapter.executeQuery(membershipSql, [
    partitionTable,
    partitionSchema,
    parentTable,
    parentSchema,
  ]);
  return (membershipResult.rows ?? []).length > 0;
}

async function handleDetachPartition(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  let partitionTableForError: string | undefined;
  try {
    const parsed = DetachPartitionSchema.parse(params);
    const { parent, partition, concurrently, finalize, schema } = parsed;
    const resolvedParent = parent ?? "";
    const resolvedPartition = partition ?? "";

    const parentErr = await checkParentPartitioned(
      adapter,
      resolvedParent,
      schema,
      "pg_detach_partition",
    );
    if (parentErr !== null) return parentErr;

    const parsedParent = parseSchemaTable(resolvedParent, schema);
    const parsedPartition = parseSchemaTable(resolvedPartition, schema);
    partitionTableForError = parsedPartition.table;
    const resolvedPartitionSchema = resolvePartitionSchema(
      resolvedPartition,
      parsedPartition.schema,
      parsedParent.schema,
      schema,
    );

    if (finalize === true && concurrently === true) {
      throw new ValidationError("Cannot specify both finalize and concurrently on pg_detach_partition.");
    }

    const partCheckResult = await adapter.executeQuery(
      `SELECT 1 FROM pg_class c JOIN pg_namespace n ON c.relnamespace = n.oid WHERE c.relname = $1 AND n.nspname = $2 AND c.relkind IN ('r', 'p')`,
      [parsedPartition.table, resolvedPartitionSchema],
    );
    if ((partCheckResult.rows ?? []).length === 0) {
      return tableNotFoundResponse(
        `Partition "${resolvedPartitionSchema}.${parsedPartition.table}" does not exist`,
        "pg_detach_partition",
        parsedPartition.table,
        "Verify the partition name using pg_list_partitions.",
      );
    }

    const isMember = await verifyPartitionMembership(
      adapter,
      parsedPartition.table,
      resolvedPartitionSchema,
      parsedParent.table,
      parsedParent.schema,
    );
    if (!isMember) {
      return notPartitionedResponse(
        `Table "${resolvedPartitionSchema}.${parsedPartition.table}" is not a partition of "${parsedParent.schema}.${parsedParent.table}". Use pg_list_partitions to see current partitions.`,
        "pg_detach_partition",
        parsedPartition.table,
      );
    }

    const parentName = sanitizeTableName(parsedParent.table, parsedParent.schema);
    const partitionName = sanitizeTableName(
      parsedPartition.table,
      resolvedPartitionSchema,
    );
    const clause = finalize === true ? " FINALIZE" : concurrently === true ? " CONCURRENTLY" : "";

    await adapter.executeQuery(
      `ALTER TABLE ${parentName} DETACH PARTITION ${partitionName}${clause}`,
    );

    return {
      success: true,
      parent: parsedParent.table,
      partition: parsedPartition.table,
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_detach_partition",
      ...(partitionTableForError !== undefined
        ? { table: partitionTableForError }
        : {}),
    });
  }
}

export function createDetachPartitionTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_detach_partition",
    description:
      "Detach a partition. Use concurrently: true for non-blocking. Use finalize: true only after an interrupted CONCURRENTLY detach.",
    group: "partitioning",
    inputSchema: DetachPartitionSchemaBase,
    outputSchema: DetachPartitionOutputSchema,
    annotations: destructive("Detach Partition"),
    icons: getToolIcons("partitioning", destructive("Detach Partition")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleDetachPartition(adapter, params),
  };
}

function fencePartitionInfoRows(
  rowsToReturn: Record<string, unknown>[],
  tableInfoRaw: Record<string, unknown> | undefined,
): { partitions: Record<string, unknown>[]; tableInfo: Record<string, unknown> | null } {
  const nonce = createResponseFenceNonce();
  const partitions = rowsToReturn.map((row) => {
    const sizeBytes = Number(row["size_bytes"] ?? 0);
    const nextRow: Record<string, unknown> = {
      ...row,
      size_bytes: sizeBytes,
      size: formatBytes(sizeBytes),
      approx_rows: Number(row["approx_rows"] ?? 0),
    };
    if (typeof nextRow["partition_name"] === "string") {
      nextRow["partition_name"] = fenceMetadataIdentifier(nextRow["partition_name"], nonce);
    }
    if (typeof nextRow["bounds"] === "string") {
      nextRow["bounds"] = fenceMetadataSqlExpr(nextRow["bounds"], nonce);
    }
    return nextRow;
  });
  const tableInfo = tableInfoRaw
    ? {
        ...tableInfoRaw,
        ...(typeof tableInfoRaw["table_name"] === "string" && {
          table_name: fenceMetadataIdentifier(tableInfoRaw["table_name"], nonce),
        }),
        ...(typeof tableInfoRaw["partition_key"] === "string" && {
          partition_key: fenceMetadataSqlExpr(tableInfoRaw["partition_key"], nonce),
        }),
        partition_count: Number(tableInfoRaw["partition_count"] ?? 0),
      }
    : null;
  return { partitions, tableInfo };
}

async function fetchPartitionInfoDetails(
  adapter: PostgresAdapter,
  schemaName: string,
  resolvedTable: string,
  limit: number,
): Promise<Record<string, unknown>> {
  const partInfoSql = `SELECT
                    c.relname as table_name,
                    CASE pt.partstrat
                        WHEN 'r' THEN 'RANGE'
                        WHEN 'l' THEN 'LIST'
                        WHEN 'h' THEN 'HASH'
                    END as partition_strategy,
                    pg_get_partkeydef(c.oid) as partition_key,
                    (SELECT count(*) FROM pg_inherits WHERE inhparent = c.oid) as partition_count
                    FROM pg_class c
                    JOIN pg_partitioned_table pt ON c.oid = pt.partrelid
                    JOIN pg_namespace n ON c.relnamespace = n.oid
                    WHERE c.relname = $1 AND n.nspname = $2`;
  const limitClause = limit > 0 ? ` LIMIT ${String(limit + 1)}` : "";
  const partitionsSql = `WITH page AS (
    SELECT c.oid, c.relname, c.relpartbound, c.reltuples
    FROM pg_class c
    JOIN pg_inherits i ON c.oid = i.inhrelid
    WHERE i.inhparent = (quote_ident($1) || '.' || quote_ident($2))::regclass
    ORDER BY c.relname${limitClause}
  )
  SELECT relname as partition_name,
         pg_get_expr(relpartbound, oid) as bounds,
         pg_table_size(oid) as size_bytes,
         GREATEST(0, reltuples::bigint) as approx_rows
  FROM page
  ORDER BY relname`;

  const [partInfo, partitionsResult] = await Promise.all([
    adapter.executeQuery(partInfoSql, [resolvedTable, schemaName]),
    adapter.executeQuery(partitionsSql, [schemaName, resolvedTable]),
  ]);
  const allRows = partitionsResult.rows ?? [];
  const truncated = limit > 0 && allRows.length > limit;
  const rowsToReturn = truncated ? allRows.slice(0, limit) : allRows;

  let totalSizeBytes: number;
  if (truncated) {
    const sizeResult = await adapter.executeQuery(
      `SELECT COALESCE(SUM(pg_table_size(inhrelid)), 0) as total_bytes FROM pg_inherits WHERE inhparent = (quote_ident($1) || '.' || quote_ident($2))::regclass`,
      [schemaName, resolvedTable],
    );
    totalSizeBytes = Number(sizeResult.rows?.[0]?.["total_bytes"] ?? 0);
  } else {
    totalSizeBytes = rowsToReturn.reduce((sum, row) => sum + Number(row["size_bytes"] ?? 0), 0);
  }

  const { partitions, tableInfo } = fencePartitionInfoRows(
    rowsToReturn,
    partInfo.rows?.[0],
  );

  const response: Record<string, unknown> = {
    success: true,
    tableInfo,
    partitions,
    totalSizeBytes,
    truncated,
  };
  if (truncated) {
    response["totalCount"] = tableInfo?.["partition_count"] ?? 0;
  }
  return response;
}

async function handlePartitionInfo(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = PartitionInfoSchema.parse(params);

    const { table: resolvedTable, schema: schemaName } = parseSchemaTable(
      parsed.table ?? "",
      parsed.schema,
    );
    const tableStatus = await checkTablePartitionStatus(
      adapter,
      resolvedTable,
      schemaName,
    );
    if (tableStatus === "not_found") {
      return tableNotFoundResponse(
        `Table "${schemaName}.${resolvedTable}" does not exist`,
        "pg_partition_info",
        resolvedTable,
      );
    }
    if (tableStatus === "not_partitioned") {
      return notPartitionedResponse(
        `Table "${schemaName}.${resolvedTable}" exists but is not partitioned. Use pg_create_partitioned_table to create a partitioned table.`,
        "pg_partition_info",
        resolvedTable,
      );
    }

    const effectiveLimit = parsed.limit ?? 50;
    if (
      !Number.isSafeInteger(effectiveLimit) ||
      effectiveLimit < 1 ||
      effectiveLimit > 10_000
    ) {
      throw new ValidationError("limit must be an integer between 1 and 10000");
    }
    return await fetchPartitionInfoDetails(
      adapter,
      schemaName,
      resolvedTable,
      effectiveLimit,
    );
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_partition_info",
    });
  }
}

export function createPartitionInfoTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_partition_info",
    description:
      "Get detailed information about a partitioned table. Returns a validation error if table is not partitioned.",
    group: "partitioning",
    inputSchema: PartitionInfoSchemaBase,
    outputSchema: PartitionInfoOutputSchema,
    annotations: readOnly("Partition Info"),
    icons: getToolIcons("partitioning", readOnly("Partition Info")),
    handler: async (params: unknown, _context: RequestContext) =>
      handlePartitionInfo(adapter, params),
  };
}
