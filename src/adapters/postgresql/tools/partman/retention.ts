/**
 * PostgreSQL pg_partman Extension Tools - Retention & Undo
 *
 * Retention policy management and partition reversal tools.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  type ToolDefinition,
  type RequestContext,
  ValidationError,
} from "../../../../types/index.js";
import { adminIdempotent, destructive } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  buildProgressContext,
  sendProgress,
} from "../../../../utils/progress-utils.js";
import {
  PartmanRetentionSchema,
  PartmanRetentionSchemaBase,
  PartmanUndoPartitionSchema,
  PartmanUndoPartitionSchemaBase,
  PartmanSetRetentionOutputSchema,
  PartmanUndoPartitionOutputSchema,
} from "../../schemas/index.js";
import {
  getPartmanSchema,
  callPartmanProcedure,
  checkTableExists,
  sanitizePartmanTableName,
} from "./helpers.js";

const VALID_INTERVAL_PATTERN =
  /^\d+\s*(second|minute|hour|day|week|month|year)s?$/i;
const VALID_NUMERIC_PATTERN = /^\d+$/;

async function assertRetentionRowUpdated(
  adapter: PostgresAdapter,
  rowsAffected: number | undefined,
  parentTable: string,
): Promise<void> {
  if ((rowsAffected ?? 0) > 0) return;

  if (!(await checkTableExists(adapter, parentTable))) {
    throw new ValidationError(`Table '${parentTable}' does not exist.`, {
      hint: "Check that you specified the correct schema and table name.",
    });
  }
  throw new ValidationError(
    `No pg_partman configuration found for ${parentTable}.`,
    {
      hint: "Use pg_partman_show_config to list existing partition sets.",
    },
  );
}

function validateRetentionRequired(
  parentTable: string | undefined,
  retention: string | null | undefined,
): string {
  if (!parentTable) {
    throw new ValidationError(
      "Validation error: Missing required parameter: parentTable.",
      {
        hint: 'Example: pg_partman_set_retention({ parentTable: "public.events", retention: "30 days" })',
      },
    );
  }
  if (retention === undefined) {
    throw new ValidationError(
      "Validation error: Missing required parameter: retention.",
      {
        hint:
          'Provide a retention period (e.g., "30 days") or pass null to explicitly disable retention. ' +
          'Example: pg_partman_set_retention({ parentTable: "public.events", retention: "30 days" })',
      },
    );
  }
  return parentTable;
}

async function handleSetRetention(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  const { parentTable: rawParent, retention, retentionKeepTable } =
    PartmanRetentionSchema.parse(params);
  const parentTable = validateRetentionRequired(rawParent, retention);

  const partmanSchema = await getPartmanSchema(adapter);
  if (retention === null || retention === "" || retention === undefined) {
    const updateParams: unknown[] = [parentTable];
    const updates: string[] = [`retention = NULL`];
    if (retentionKeepTable !== undefined) {
      updateParams.push(retentionKeepTable);
      updates.push(`retention_keep_table = $2`);
    }
    const result = await adapter.executeQuery(
      `UPDATE ${partmanSchema}.part_config SET ${updates.join(", ")} WHERE parent_table = $1`,
      updateParams,
    );
    await assertRetentionRowUpdated(adapter, result.rowsAffected, parentTable);
    return {
      success: true,
      parentTable,
      retention: null,
      ...(retentionKeepTable !== undefined ? { retentionKeepTable } : {}),
      message:
        "Retention policy disabled - partitions will no longer be automatically dropped or detached",
    };
  }

  if (
    !VALID_INTERVAL_PATTERN.test(retention) &&
    !VALID_NUMERIC_PATTERN.test(retention)
  ) {
    throw new ValidationError(`Invalid retention format '${retention}'.`, {
      hint:
        "Use PostgreSQL interval syntax (e.g., '30 days', '6 months', '1 year') " +
        "or integer value for integer-based partitions.",
    });
  }

  const updateParams: unknown[] = [parentTable, retention];
  const updates: string[] = [`retention = $2`];
  if (retentionKeepTable !== undefined) {
    updateParams.push(retentionKeepTable);
    updates.push(`retention_keep_table = $3`);
  }

  const result = await adapter.executeQuery(
    `UPDATE ${partmanSchema}.part_config SET ${updates.join(", ")} WHERE parent_table = $1 RETURNING partition_type, retention_keep_table`,
    updateParams,
  );
  await assertRetentionRowUpdated(adapter, result.rowsAffected, parentTable);

  const row = result.rows?.[0];
  const partitionTypeRaw = row?.["partition_type"];
  const partitionType =
    typeof partitionTypeRaw === "string" ? partitionTypeRaw : "range";
  const persistedKeepTable =
    typeof row?.["retention_keep_table"] === "boolean"
      ? row["retention_keep_table"]
      : (retentionKeepTable ?? false);
  const isIntegerBased =
    VALID_NUMERIC_PATTERN.test(retention) ||
    partitionType.toLowerCase() === "native" ||
    partitionType.toLowerCase().includes("id");
  const retentionPhrase = isIntegerBased
    ? `partitions with values below ${retention}`
    : `partitions older than ${retention}`;

  return {
    success: true,
    parentTable,
    retention,
    retentionKeepTable: persistedKeepTable,
    message: `Retention policy set: ${retentionPhrase} will be ${persistedKeepTable ? "detached" : "dropped"}`,
  };
}

export function createPartmanSetRetentionTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_partman_set_retention",
    description: `Configure retention policy for a partition set.
Partitions older than the retention period will be dropped or detached during maintenance.`,
    group: "partman",
    inputSchema: PartmanRetentionSchemaBase,
    outputSchema: PartmanSetRetentionOutputSchema,
    annotations: adminIdempotent("Set Partition Retention"),
    icons: getToolIcons("partman", adminIdempotent("Set Partition Retention")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        return await handleSetRetention(adapter, params);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_partman_set_retention",
        });
      }
    },
  };
}

async function handleUndoPartition(
  adapter: PostgresAdapter,
  params: unknown,
  context: RequestContext,
): Promise<Record<string, unknown>> {
  const { parentTable, targetTable, batchSize, keepTable } =
    PartmanUndoPartitionSchema.parse(params);
  if (!parentTable || !targetTable) {
    const missing: string[] = [];
    if (!parentTable) missing.push("parentTable");
    if (!targetTable) missing.push("targetTable (or target)");
    throw new ValidationError(`Validation error: Missing required parameters: ${missing.join(", ")}.`, {
      hint: 'Example: pg_partman_undo_partition({ parentTable: "public.events", targetTable: "public.events_archive" }). Target table must exist first.',
      aliases: { target: "targetTable" },
    });
  }

  const validatedParentTable = sanitizePartmanTableName(
    parentTable.includes(".") ? parentTable : `public.${parentTable}`,
  );
  const validatedTargetTable = sanitizePartmanTableName(
    targetTable.includes(".") ? targetTable : `public.${targetTable}`,
  );
  const [partmanSchema, parentExists, targetExists] = await Promise.all([getPartmanSchema(adapter), checkTableExists(adapter, validatedParentTable), checkTableExists(adapter, validatedTargetTable)]);
  if (!parentExists) {
    throw new ValidationError(`Table '${validatedParentTable}' does not exist.`, {
      hint: "Check that you specified the correct schema and table name.",
    });
  }
  if (!targetExists) {
    throw new ValidationError(`Target table '${validatedTargetTable}' does not exist.`, {
      hint: "pg_partman's undo_partition requires the target table to exist before consolidating data. Create the target table first with the same structure as the parent table.",
    });
  }

  const args: string[] = [
    `p_parent_table := '${validatedParentTable}'`,
    `p_target_table := '${validatedTargetTable}'`,
  ];
  if (batchSize !== undefined) {
    if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 10_000) {
      throw new ValidationError("batchSize must be an integer between 1 and 10000");
    }
    // [AGENT-HINT]: MCP parameter `batchSize` maps to pg_partman's `p_loop_count` (max loop iterations), not row batch size.
    args.push(`p_loop_count := ${String(batchSize)}`);
  }
  if (keepTable !== undefined) {
    args.push(`p_keep_table := ${keepTable ? "true" : "false"}`);
  }
  const sql = `CALL ${partmanSchema}.undo_partition_proc(${args.join(", ")})`;
  const progress = buildProgressContext(context);
  await sendProgress(progress, 1, 2, "Undoing partition set...");
  try {
    await callPartmanProcedure(adapter, partmanSchema, sql);
    await sendProgress(progress, 2, 2, "Partition set undone");
  } catch (error: unknown) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    const firstLine = errorMsg.split("\n")[0] ?? errorMsg;
    throw new ValidationError(
      firstLine.includes("No entry in part_config")
        ? `No pg_partman configuration found for '${validatedParentTable}'.`
        : `Failed to undo partition: ${firstLine}`,
      {
        parentTable: validatedParentTable,
        targetTable: validatedTargetTable,
        hint: "Use pg_partman_show_config to verify the partition set exists and is properly configured.",
      },
    );
  }

  const keepTableValue = keepTable ?? true;
  return {
    success: true,
    parentTable: validatedParentTable,
    targetTable: validatedTargetTable,
    message: `Partition set removed for ${validatedParentTable}. Data consolidated to ${validatedTargetTable}.`,
    note: keepTableValue
      ? `The parent table and detached child partitions still exist. To clean up: DROP TABLE ${validatedParentTable} CASCADE;`
      : `The parent table still exists. To clean up: DROP TABLE ${validatedParentTable} CASCADE;`,
  };
}

export function createPartmanUndoPartitionTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_partman_undo_partition",
    description: `Convert a partitioned table back to a regular table by moving all data from child partitions to a TARGET table.

IMPORTANT: The targetTable parameter is REQUIRED. pg_partman does not consolidate data back to the parent table directly.
You must first create an empty table with the same structure as the parent, then specify it as targetTable.

Example: pg_partman_undo_partition({ parentTable: "public.events", targetTable: "public.events_consolidated" })`,
    group: "partman",
    inputSchema: PartmanUndoPartitionSchemaBase,
    outputSchema: PartmanUndoPartitionOutputSchema,
    annotations: destructive("Undo Partitioning"),
    icons: getToolIcons("partman", destructive("Undo Partitioning")),
    handler: async (params: unknown, context: RequestContext) => {
      try {
        return await handleUndoPartition(adapter, params, context);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_partman_undo_partition",
        });
      }
    },
  };
}
