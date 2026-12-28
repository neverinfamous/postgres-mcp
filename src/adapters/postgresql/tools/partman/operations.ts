/**
 * PostgreSQL pg_partman Extension Tools - Operations
 *
 * Partition data operations: check_default, partition_data.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  type ToolDefinition,
  type RequestContext,
  ValidationError,
  ExtensionNotAvailableError,
} from "../../../../types/index.js";
import { readOnly, write } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  formatHandlerErrorResponse,
  getPgSqlState,
} from "../core/error-helpers.js";
import {
  buildProgressContext,
  sendProgress,
} from "../../../../utils/progress-utils.js";
import { quoteCatalogIdentifier } from "../../../../utils/identifiers.js";
import { createResponseFenceNonce } from "../../../../utils/log-sanitizer.js";
import { fenceMetadataQualifiedIdentifier } from "../../metadata-fencing.js";
import {
  PartmanCheckDefaultSchema,
  PartmanCheckDefaultSchemaBase,
  PartmanPartitionDataSchema,
  PartmanPartitionDataSchemaBase,
  PartmanCheckDefaultOutputSchema,
  PartmanPartitionDataOutputSchema,
} from "../../schemas/index.js";
import {
  getPartmanSchema,
  callPartmanProcedure,
  checkTableExists,
  sanitizePartmanTableName,
} from "./helpers.js";

async function buildNoDefaultResponse(
  adapter: PostgresAdapter,
  parentTable: string,
): Promise<Record<string, unknown>> {
  const [tableSchema, tableName] = parentTable.includes(".")
    ? [parentTable.split(".")[0], parentTable.split(".")[1]]
    : ["public", parentTable];

  const [hasChildrenResult, partitionedCheckResult] = await Promise.all([
    adapter.executeQuery(
      `SELECT 1 FROM pg_inherits i
       JOIN pg_class p ON p.oid = i.inhparent
       JOIN pg_namespace pn ON pn.oid = p.relnamespace
       WHERE (pn.nspname || '.' || p.relname) = $1
       LIMIT 1`,
      [parentTable],
    ),
    adapter.executeQuery(
      `SELECT relkind FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname = $2`,
      [tableSchema, tableName],
    ),
  ]);

  const isActuallyPartitioned =
    partitionedCheckResult.rows?.[0]?.["relkind"] === "p";

  if ((hasChildrenResult.rows?.length ?? 0) === 0) {
    if (isActuallyPartitioned) {
      return {
        success: true,
        parentTable,
        hasDefault: false,
        isPartitioned: true,
        hasChildPartitions: false,
        message:
          "Table is partitioned but has no child partitions yet. Run pg_partman_run_maintenance or insert data to create partitions. " +
          "TIP: For empty tables, configure pg_partman with startPartition before running maintenance.",
      };
    }
    return {
      success: true,
      parentTable,
      hasDefault: false,
      isPartitioned: false,
      hasChildPartitions: false,
      message:
        "Table is not a partitioned table. Create it with PARTITION BY clause to enable partitioning.",
    };
  }

  return {
    success: true,
    parentTable,
    hasDefault: false,
    isPartitioned: true,
    hasChildPartitions: true,
    message:
      "Table is partitioned with child partitions but has no default partition. This is normal if the partition set was created without a default.",
  };
}

async function handleCheckDefault(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  const { parentTable } = PartmanCheckDefaultSchema.parse(params);
  if (!parentTable) {
    throw new ValidationError(
      'Validation error: parentTable parameter is required. Specify the parent table (e.g., "public.events") to check its default partition.',
      {
        hint: "Use pg_partman_show_config to list all partition sets first.",
      },
    );
  }

  const qualifiedParent = parentTable.includes(".")
    ? parentTable
    : `public.${parentTable}`;

  if (!(await checkTableExists(adapter, qualifiedParent))) {
    throw new ValidationError(
      `Table '${parentTable}' does not exist. Cannot check default partition for non-existent table.`,
      {
        hint: "Verify the table name or use pg_partman_show_config to list existing partition sets.",
      },
    );
  }

  const result = await adapter.executeQuery(
    `SELECT c.relname as default_partition, n.nspname as schema
     FROM pg_inherits i
     JOIN pg_class c ON c.oid = i.inhrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     JOIN pg_class p ON p.oid = i.inhparent
     JOIN pg_namespace pn ON pn.oid = p.relnamespace
     CROSS JOIN LATERAL (
       SELECT (c.relpartbound IS NOT NULL AND pg_get_expr(c.relpartbound, c.oid) = 'DEFAULT') AS is_default
     ) d
     WHERE (pn.nspname || '.' || p.relname) = $1
       AND (d.is_default OR c.relname LIKE '%\\_default' ESCAPE '\\')
     ORDER BY d.is_default DESC NULLS LAST
     LIMIT 1`,
    [qualifiedParent],
  );
  const defaultInfo = result.rows?.[0];
  if (!defaultInfo) {
    return buildNoDefaultResponse(adapter, qualifiedParent);
  }

  const defSchema = String(defaultInfo["schema"]);
  const defPart = String(defaultInfo["default_partition"]);
  const defaultPartitionName = `${defSchema}.${defPart}`;
  const quotedDefaultPartition = `${quoteCatalogIdentifier(defSchema)}.${quoteCatalogIdentifier(defPart)}`;
  const countResult = await adapter.executeQuery(
    `SELECT COUNT(*) FROM (SELECT 1 FROM ${quotedDefaultPartition} LIMIT 1) t`,
  );
  const rowCount = Number(countResult.rows?.[0]?.["count"] ?? 0);

  const hasData = rowCount > 0;
  return {
    success: true,
    parentTable,
    hasDefault: true,
    defaultPartition: fenceMetadataQualifiedIdentifier(
      defaultPartitionName,
      createResponseFenceNonce(),
    ),
    hasDataInDefault: hasData,
    recommendation: hasData
      ? "Run pg_partman_partition_data to move data to appropriate child partitions"
      : "Default partition is empty - no action needed",
  };
}

/**
 * Check for data in default partition
 */
export function createPartmanCheckDefaultTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_partman_check_default",
    description: `Check if any data exists in the default partition that should be moved to child partitions.
Data in default indicates partitions may be missing for certain time/value ranges.`,
    group: "partman",
    inputSchema: PartmanCheckDefaultSchemaBase,
    outputSchema: PartmanCheckDefaultOutputSchema,
    annotations: readOnly("Check Partman Default"),
    icons: getToolIcons("partman", readOnly("Check Partman Default")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        return await handleCheckDefault(adapter, params);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_partman_check_default",
        });
      }
    },
  };
}

async function countDefaultRows(
  adapter: PostgresAdapter,
  defaultPartitionName: string,
): Promise<number> {
  const res = await adapter.executeQuery(
    `SELECT COUNT(*)::int as count FROM ${defaultPartitionName}`,
  );
  return Number(res.rows?.[0]?.["count"] ?? 0);
}

function buildPartitionDataProcArgs(
  safeParent: string,
  batchSize: number | undefined,
  lockWaitSeconds: number | undefined,
): string[] {
  const args: string[] = [`p_parent_table := '${safeParent}'`];
  if (batchSize !== undefined) {
    if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 10_000) {
      throw new ValidationError("batchSize must be an integer between 1 and 10000");
    }
    // [AGENT-HINT]: MCP parameter `batchSize` maps to pg_partman's `p_loop_count` (max loop iterations), not row batch size.
    args.push(`p_loop_count := ${String(batchSize)}`);
  }
  if (lockWaitSeconds !== undefined) {
    if (!Number.isFinite(lockWaitSeconds) || lockWaitSeconds < 0) {
      throw new ValidationError("lockWaitSeconds must be a non-negative number");
    }
    args.push(`p_lock_wait := ${String(lockWaitSeconds)}`);
  }
  return args;
}

async function findDefaultPartitionName(
  adapter: PostgresAdapter,
  schemaName: string,
  tableName: string,
): Promise<string | null> {
  const result = await adapter.executeQuery(
    `SELECT c.relname AS default_partition, n.nspname AS schema
     FROM pg_inherits i
     JOIN pg_class c ON c.oid = i.inhrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     JOIN pg_class p ON p.oid = i.inhparent
     JOIN pg_namespace pn ON pn.oid = p.relnamespace
     WHERE pn.nspname = $1
       AND p.relname = $2
       AND (pg_get_expr(c.relpartbound, c.oid) = 'DEFAULT' OR c.relname LIKE '%\\_default' ESCAPE '\\')
     ORDER BY (pg_get_expr(c.relpartbound, c.oid) = 'DEFAULT') DESC NULLS LAST
     LIMIT 1`,
    [schemaName, tableName],
  );
  const row = result.rows?.[0];
  if (!row) return null;
  const defSchema = String(row["schema"]);
  const defPart = String(row["default_partition"]);
  return `${quoteCatalogIdentifier(defSchema)}.${quoteCatalogIdentifier(defPart)}`;
}

async function assertPartmanConfigExists(
  adapter: PostgresAdapter,
  partmanSchema: string,
  parentTable: string,
): Promise<void> {
  let configResult;
  try {
    configResult = await adapter.executeQuery(
      `SELECT control, epoch FROM ${partmanSchema}.part_config WHERE parent_table = $1`,
      [parentTable],
    );
  } catch (err: unknown) {
    if (getPgSqlState(err) === "42P01") {
      throw new ExtensionNotAvailableError("pg_partman");
    }
    throw err;
  }
  if (!configResult.rows?.[0]) {
    throw new ValidationError(
      `No pg_partman configuration found for ${parentTable}`,
    );
  }
}

async function handlePartitionData(
  adapter: PostgresAdapter,
  params: unknown,
  context: RequestContext,
): Promise<Record<string, unknown>> {
  const { parentTable, batchSize, lockWaitSeconds } =
    PartmanPartitionDataSchema.parse(params);
  if (!parentTable) {
    throw new ValidationError(
      'Validation error: parentTable parameter is required. Specify the parent table (e.g., "public.events") to move data from its default partition.',
      { hint: "Use pg_partman_show_config to list all partition sets first." },
    );
  }

  if (!(await checkTableExists(adapter, parentTable))) {
    throw new ValidationError(
      `Table '${parentTable}' does not exist. Cannot move data from default partition for non-existent table.`,
      {
        hint: "Verify the table name or use pg_partman_show_config to list existing partition sets.",
      },
    );
  }

  const safeParent = sanitizePartmanTableName(parentTable);
  const args = buildPartitionDataProcArgs(
    safeParent,
    batchSize,
    lockWaitSeconds,
  );
  const partmanSchema = await getPartmanSchema(adapter);
  await assertPartmanConfigExists(adapter, partmanSchema, parentTable);
  const [parentSchemaName, parentTableName] = parentTable.includes(".")
    ? [parentTable.slice(0, parentTable.indexOf(".")), parentTable.slice(parentTable.indexOf(".") + 1)]
    : ["public", parentTable];
  const defaultPartitionName = await findDefaultPartitionName(adapter, parentSchemaName, parentTableName);

  const progress = buildProgressContext(context);
  await sendProgress(progress, 1, 3, "Counting default partition rows...");

  const rowsBeforeMove =
    defaultPartitionName !== null
      ? await countDefaultRows(adapter, defaultPartitionName)
      : 0;
  await sendProgress(
    progress,
    2,
    3,
    "Moving rows to child partitions...",
  );
  const sql = `CALL ${partmanSchema}.partition_data_proc(${args.join(", ")})`;
  try {
    await callPartmanProcedure(adapter, partmanSchema, sql);
  } catch (e: unknown) {
    const errorMsg = e instanceof Error ? e.message : String(e);
    throw new ValidationError(
      `Failed to move data from default partition: ${errorMsg.split("\n")[0] ?? errorMsg}`,
      {
        parentTable,
        hint:
          "Ensure pg_partman is properly installed and the partition set is configured correctly. " +
          "Use pg_partman_show_config to verify configuration.",
      },
    );
  }

  const rowsAfterMove =
    defaultPartitionName !== null
      ? await countDefaultRows(adapter, defaultPartitionName)
      : 0;
  await sendProgress(progress, 3, 3, "Data partitioning complete");
  const rowsMoved = rowsBeforeMove - rowsAfterMove;

  return {
    success: true,
    parentTable,
    rowsMoved: rowsMoved > 0 ? rowsMoved : 0,
    rowsRemaining: rowsAfterMove,
    message:
      rowsMoved > 0
        ? `Data partitioning completed - ${String(rowsMoved)} rows moved from default to child partitions`
        : "Data partitioning completed - no rows needed to be moved (default partition empty or already partitioned)",
  };
}

/**
 * Move data from default to child partitions
 */
export function createPartmanPartitionDataTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_partman_partition_data",
    description: `Move data from the default partition to appropriate child partitions.
Creates new partitions if needed for the data being moved.`,
    group: "partman",
    inputSchema: PartmanPartitionDataSchemaBase,
    outputSchema: PartmanPartitionDataOutputSchema,
    annotations: write("Partition Data"),
    icons: getToolIcons("partman", write("Partition Data")),
    handler: async (params: unknown, context: RequestContext) => {
      try {
        return await handlePartitionData(adapter, params, context);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_partman_partition_data",
        });
      }
    },
  };
}
