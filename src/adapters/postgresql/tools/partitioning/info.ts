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
import { assertSafeSqlFragment } from "../../../../utils/pg-sql-fragments.js";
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
} from "./management.js";

async function checkParentPartitioned(
  adapter: PostgresAdapter,
  parent: string,
  schema: string | undefined,
): Promise<Record<string, unknown> | null> {
  const parsedParent = parseSchemaTable(parent, schema);
  const parentStatus = await checkTablePartitionStatus(
    adapter,
    parsedParent.table,
    parsedParent.schema,
  );
  if (parentStatus === "not_found") {
    return {
      success: false,
      error: `Table "${parsedParent.schema}.${parsedParent.table}" does not exist`,
    };
  }
  if (parentStatus === "not_partitioned") {
    return {
      success: false,
      error: `Table "${parsedParent.schema}.${parsedParent.table}" exists but is not partitioned`,
    };
  }
  return null;
}

async function handleAttachPartition(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  let parsed: ReturnType<typeof AttachPartitionSchema.parse>;
  try {
    parsed = AttachPartitionSchema.parse(params);
  } catch (zodError: unknown) {
    return formatHandlerErrorResponse(zodError, {
      tool: "pg_attach_partition",
    });
  }
  const { parent, partition, forValues, schema } = parsed;
  const resolvedParent = parent ?? "";
  const resolvedPartition = partition ?? "";
  const resolvedForValues = forValues ?? "";

  const parentErr = await checkParentPartitioned(adapter, resolvedParent, schema);
  if (parentErr !== null) return parentErr;

  const parsedPartCheck = parseSchemaTable(resolvedPartition, schema);
  const partCheckResult = await adapter.executeQuery(
    `SELECT 1 FROM pg_class c JOIN pg_namespace n ON c.relnamespace = n.oid WHERE c.relname = $1 AND n.nspname = $2 AND c.relkind IN ('r', 'p')`,
    [parsedPartCheck.table, parsedPartCheck.schema],
  );
  if ((partCheckResult.rows ?? []).length === 0) {
    return {
      success: false,
      error: `Partition table "${parsedPartCheck.schema}.${parsedPartCheck.table}" does not exist`,
    };
  }

  const parsedParent = parseSchemaTable(resolvedParent, schema);
  const parsedPartition = parseSchemaTable(resolvedPartition, schema);
  const resolvedPartitionSchema = resolvedPartition.includes(".")
    ? parsedPartition.schema
    : (schema ?? parsedParent.schema);

  try {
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
      : assertSafeSqlFragment(resolvedForValues, "forValues");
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
      table: parsedPartition.table,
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
  let parsed: ReturnType<typeof DetachPartitionSchema.parse>;
  try {
    parsed = DetachPartitionSchema.parse(params);
  } catch (zodError: unknown) {
    return formatHandlerErrorResponse(zodError, {
      tool: "pg_detach_partition",
    });
  }
  const { parent, partition, concurrently, finalize, schema } = parsed;
  const resolvedParent = parent ?? "";
  const resolvedPartition = partition ?? "";

  const parentErr = await checkParentPartitioned(adapter, resolvedParent, schema);
  if (parentErr !== null) return parentErr;

  const parsedPartCheck = parseSchemaTable(resolvedPartition, schema);
  const partCheckResult = await adapter.executeQuery(
    `SELECT 1 FROM pg_class c JOIN pg_namespace n ON c.relnamespace = n.oid WHERE c.relname = $1 AND n.nspname = $2`,
    [parsedPartCheck.table, parsedPartCheck.schema],
  );
  if ((partCheckResult.rows ?? []).length === 0) {
    return {
      success: false,
      error: `Partition "${parsedPartCheck.schema}.${parsedPartCheck.table}" does not exist`,
    };
  }

  const parsedParent = parseSchemaTable(resolvedParent, schema);
  const parsedPartition = parseSchemaTable(resolvedPartition, schema);
  const resolvedPartitionSchema = resolvedPartition.includes(".")
    ? parsedPartition.schema
    : (schema ?? parsedParent.schema);

  const isMember = await verifyPartitionMembership(
    adapter,
    parsedPartition.table,
    resolvedPartitionSchema,
    parsedParent.table,
    parsedParent.schema,
  );
  if (!isMember) {
    return {
      success: false,
      error: `Table "${resolvedPartitionSchema}.${parsedPartition.table}" is not a partition of "${parsedParent.schema}.${parsedParent.table}". Use pg_list_partitions to see current partitions.`,
      code: "VALIDATION_ERROR",
    };
  }

  const parentName = sanitizeTableName(parsedParent.table, parsedParent.schema);
  const partitionName = sanitizeTableName(
    parsedPartition.table,
    resolvedPartitionSchema,
  );
  const clause =
    finalize === true
      ? " FINALIZE"
      : concurrently === true
        ? " CONCURRENTLY"
        : "";

  try {
    await adapter.executeQuery(
      `ALTER TABLE ${parentName} DETACH PARTITION ${partitionName}${clause}`,
    );
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_detach_partition",
      table: parsedPartition.table,
    });
  }

  return {
    success: true,
    parent: parsedParent.table,
    partition: parsedPartition.table,
  };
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
  const partInfo = await adapter.executeQuery(partInfoSql, [
    resolvedTable,
    schemaName,
  ]);

  let partitionsSql = `SELECT
                    c.relname as partition_name,
                    pg_get_expr(c.relpartbound, c.oid) as bounds,
                    pg_table_size(c.oid) as size_bytes,
                    GREATEST(0, (SELECT reltuples::bigint FROM pg_class WHERE oid = c.oid)) as approx_rows
                    FROM pg_class c
                    JOIN pg_inherits i ON c.oid = i.inhrelid
                    WHERE i.inhparent = (quote_ident($1) || '.' || quote_ident($2))::regclass
                    ORDER BY c.relname`;
  if (limit > 0) {
    partitionsSql += ` LIMIT ${String(limit + 1)}`;
  }

  const partitionsResult = await adapter.executeQuery(partitionsSql, [
    schemaName,
    resolvedTable,
  ]);
  const allRows = partitionsResult.rows ?? [];
  const truncated = limit > 0 && allRows.length > limit;
  const rowsToReturn = truncated ? allRows.slice(0, limit) : allRows;

  const totalSizeSql = `SELECT COALESCE(SUM(pg_table_size(inhrelid)), 0) as total_bytes
                        FROM pg_inherits WHERE inhparent = (quote_ident($1) || '.' || quote_ident($2))::regclass`;
  const sizeResult = await adapter.executeQuery(totalSizeSql, [
    schemaName,
    resolvedTable,
  ]);
  const totalSizeBytes = Number(sizeResult.rows?.[0]?.["total_bytes"] ?? 0);

  const partitions = rowsToReturn.map((row) => {
    const sizeBytes = Number(row["size_bytes"] ?? 0);
    return {
      ...row,
      size_bytes: sizeBytes,
      size: formatBytes(sizeBytes),
      approx_rows: Number(row["approx_rows"] ?? 0),
    };
  });

  const tableInfoRaw = partInfo.rows?.[0];
  const tableInfo = tableInfoRaw
    ? {
        ...tableInfoRaw,
        partition_count: Number(tableInfoRaw["partition_count"] ?? 0),
      }
    : null;

  const response: Record<string, unknown> = {
    success: true,
    tableInfo,
    partitions,
    totalSizeBytes,
    truncated,
  };
  if (truncated) {
    response["totalCount"] = tableInfo?.partition_count ?? 0;
  }
  return response;
}

async function handlePartitionInfo(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  let parsed: ReturnType<typeof PartitionInfoSchema.parse>;
  try {
    parsed = PartitionInfoSchema.parse(params);
  } catch (zodError: unknown) {
    return formatHandlerErrorResponse(zodError, {
      tool: "pg_partition_info",
    });
  }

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
    return {
      success: false,
      error: `Table "${schemaName}.${resolvedTable}" does not exist`,
    };
  }
  if (tableStatus === "not_partitioned") {
    return {
      success: false,
      error: `Table "${schemaName}.${resolvedTable}" exists but is not partitioned. Use pg_create_partitioned_table to create a partitioned table.`,
    };
  }

  const effectiveLimit = parsed.limit ?? 50;
  if (!Number.isInteger(effectiveLimit) || effectiveLimit < 0) {
    return formatHandlerErrorResponse(
      new ValidationError("limit must be a non-negative integer"),
      { tool: "pg_partition_info" },
    );
  }
  return fetchPartitionInfoDetails(
    adapter,
    schemaName,
    resolvedTable,
    effectiveLimit,
  );
}

export function createPartitionInfoTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_partition_info",
    description:
      "Get detailed information about a partitioned table. Returns warning if table is not partitioned.",
    group: "partitioning",
    inputSchema: PartitionInfoSchemaBase,
    outputSchema: PartitionInfoOutputSchema,
    annotations: readOnly("Partition Info"),
    icons: getToolIcons("partitioning", readOnly("Partition Info")),
    handler: async (params: unknown, _context: RequestContext) =>
      handlePartitionInfo(adapter, params),
  };
}
