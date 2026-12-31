/**
 * PostgreSQL pg_partman Extension Tools - Maintenance
 *
 * [INTENT]: Execute pg_partman partition maintenance for a single parent table or all managed sets.
 * [SIDE-EFFECT]: Invokes `<partman>.run_maintenance(...)` on PostgreSQL and emits progress notifications.
 * [INVARIANT]: Sanitizes parent table identifiers, fences untrusted PG error reasons per response nonce,
 * and stops gracefully when the request abort signal fires.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  type ToolDefinition,
  type RequestContext,
  ValidationError,
} from "../../../../types/index.js";
import { write } from "../../../../utils/annotations.js";
import { runSequential } from "../../../../utils/async-helpers.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { asString } from "../../../../utils/type-guards.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  createResponseFenceNonce,
  fenceUntrustedContent,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";
import { fenceMetadataQualifiedIdentifier } from "../../metadata-fencing.js";
import {
  buildProgressContext,
  sendProgress,
} from "../../../../utils/progress-utils.js";
import {
  PartmanRunMaintenanceSchema,
  PartmanRunMaintenanceSchemaBase,
  PartmanRunMaintenanceOutputSchema,
} from "../../schemas/index.js";
import {
  getPartmanSchema,
  checkTableExists,
  sanitizePartmanTableName,
} from "./helpers.js";

function isNoChildTablesError(msg: string): boolean {
  return (
    msg.includes("Child table given does not exist") ||
    msg.includes("<NULL>") ||
    msg.includes("Partition set has no child") ||
    msg.includes("No child tables exist")
  );
}

function cleanPgErrorMessage(error: unknown, fallback = "Unknown error"): string {
  const raw = error instanceof Error ? error.message : fallback;
  const firstLine = raw.split("\n")[0] ?? raw;
  return firstLine.replace(/\s+CONTEXT:.*$/i, "").trim();
}

async function runSingleMaintenance(
  adapter: PostgresAdapter,
  partmanSchema: string,
  parentTable: string,
  analyze: boolean | undefined,
  context: RequestContext,
): Promise<Record<string, unknown>> {
  if (!(await checkTableExists(adapter, parentTable))) {
    throw new ValidationError(`Table '${parentTable}' does not exist.`, {
      hint: "Check that you specified the correct schema and table name.",
    });
  }

  const configCheck = await adapter.executeQuery(
    `SELECT 1 FROM ${partmanSchema}.part_config WHERE parent_table = $1`,
    [parentTable],
  );
  if ((configCheck.rows?.length ?? 0) === 0) {
    throw new ValidationError(
      `Table '${parentTable}' is not managed by pg_partman.`,
      {
        parentTable,
        hint: "Use pg_partman_create_parent to set up partitioning, or pg_partman_show_config to list managed tables.",
      },
    );
  }

  const safeParent = sanitizePartmanTableName(parentTable);
  const args: string[] = [`p_parent_table := '${safeParent}'`];
  if (analyze !== undefined) {
    args.push(`p_analyze := ${analyze ? "true" : "false"}`);
  }

  const progress = buildProgressContext(context);
  await sendProgress(
    progress,
    1,
    2,
    `Running partition maintenance for ${parentTable}...`,
  );

  try {
    await adapter.executeQuery(
      `SELECT ${partmanSchema}.run_maintenance(${args.join(", ")})`,
    );
    await sendProgress(progress, 2, 2, "Partition maintenance complete");
    return {
      success: true,
      parentTable,
      analyze: analyze ?? true,
      message: `Maintenance completed for ${parentTable}`,
    };
  } catch (e: unknown) {
    const fullError = e instanceof Error ? e.message : String(e);
    if (isNoChildTablesError(fullError)) {
      return {
        success: true,
        parentTable,
        analyze: analyze ?? true,
        message:
          "Partition set has no child partitions yet. Insert data to create partitions.",
      };
    }
    throw new ValidationError(cleanPgErrorMessage(e, fullError), {
      parentTable,
      hint:
        "Check that the parent table exists, is properly partitioned, and has valid pg_partman configuration. " +
        "Use pg_partman_show_config to verify configuration.",
    });
  }
}

async function maintainPartitionConfig(
  adapter: PostgresAdapter,
  partmanSchema: string,
  table: string,
  tableExists: boolean,
  analyze: boolean | undefined,
  state: {
    maintained: string[];
    orphanedTables: string[];
    errors: { table: string; reason: string }[];
  },
  nonce: string,
): Promise<string> {
  const fencedTable = fenceMetadataQualifiedIdentifier(table, nonce);
  if (!tableExists) {
    state.orphanedTables.push(fencedTable);
    return `Checked ${sanitizeLogText(table)} (orphaned)`;
  }
  try {
    const safeTable = sanitizePartmanTableName(table);
    const args: string[] = [`p_parent_table := '${safeTable}'`];
    if (analyze !== undefined) {
      args.push(`p_analyze := ${analyze ? "true" : "false"}`);
    }
    await adapter.executeQuery(`SELECT ${partmanSchema}.run_maintenance(${args.join(", ")})`);
    state.maintained.push(fencedTable);
  } catch (error: unknown) {
    const fullError = error instanceof Error ? error.message : String(error);
    if (isNoChildTablesError(fullError)) {
      state.maintained.push(fencedTable);
    } else {
      const reason = cleanPgErrorMessage(error);
      state.errors.push({
        table: fencedTable,
        reason: fenceUntrustedContent(sanitizeLogText(reason), 1024, nonce),
      });
    }
  }
  return `Maintained ${sanitizeLogText(table)}`;
}

async function runAllMaintenance(
  adapter: PostgresAdapter,
  partmanSchema: string,
  analyze: boolean | undefined,
  context: RequestContext,
): Promise<Record<string, unknown>> {
  const configsResult = await adapter.executeQuery(
    `SELECT parent_table, (to_regclass(parent_table) IS NOT NULL) AS table_exists FROM ${partmanSchema}.part_config`,
  );
  const configs = configsResult.rows ?? [];
  const nonce = createResponseFenceNonce();
  const state = {
    maintained: [] as string[],
    orphanedTables: [] as string[],
    errors: [] as { table: string; reason: string }[],
  };
  const progress = buildProgressContext(context);
  const totalConfigs = configs.length;
  let processed = 0;
  let aborted = false;

  await runSequential(configs, async (config) => {
    if (progress?.signal?.aborted === true) {
      aborted = true;
      return;
    }
    const tableExists =
      config["table_exists"] === undefined ? true : Boolean(config["table_exists"]);
    const msg = await maintainPartitionConfig(
      adapter,
      partmanSchema,
      asString(config["parent_table"]),
      tableExists,
      analyze,
      state,
      nonce,
    );
    processed += 1;
    await sendProgress(progress, processed, totalConfigs, msg);
  });

  const { maintained, orphanedTables, errors } = state;
  const unprocessed = Math.max(0, totalConfigs - processed);
  const skippedCount = orphanedTables.length + errors.length;
  const allFailed = !aborted && maintained.length === 0 && skippedCount > 0;
  const partial =
    (maintained.length > 0 && skippedCount > 0) || (aborted && unprocessed > 0);

  return {
    success: !allFailed && !aborted,
    ...(partial ? { partial: true } : {}),
    ...(aborted ? { aborted: true, unprocessed } : {}),
    parentTable: "all",
    analyze: analyze ?? true,
    maintained,
    ...(orphanedTables.length > 0 && {
      orphaned: {
        count: orphanedTables.length,
        tables: orphanedTables,
        hint: `Remove orphaned configs: DELETE FROM ${partmanSchema}.part_config WHERE parent_table = '<table_name>';`,
      },
    }),
    ...(errors.length > 0 && { errors }),
    message: aborted
      ? `Maintenance aborted after ${String(processed)} of ${String(totalConfigs)} partition sets (${String(unprocessed)} unprocessed).`
      : allFailed
        ? errors.length === 0
          ? `Maintenance skipped all ${String(skippedCount)} partition sets (${String(orphanedTables.length)} orphaned, 0 errors).`
          : `Maintenance failed for all ${String(skippedCount)} partition sets (${String(orphanedTables.length)} orphaned, ${String(errors.length)} errors).`
        : skippedCount > 0
          ? `Maintenance completed for ${String(maintained.length)} partition sets. ${String(skippedCount)} skipped (${String(orphanedTables.length)} orphaned, ${String(errors.length)} errors).`
          : `Maintenance completed for all ${String(maintained.length)} partition sets`,
  };
}

/**
 * Run partition maintenance
 */
export function createPartmanRunMaintenanceTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_partman_run_maintenance",
    description: `Run partition maintenance to create new child partitions and enforce retention policies.
Should be executed regularly (e.g., via pg_cron) to keep partitions current.
Maintains all partition sets if no specific parent table is specified.`,
    group: "partman",
    inputSchema: PartmanRunMaintenanceSchemaBase,
    outputSchema: PartmanRunMaintenanceOutputSchema,
    annotations: write("Run Partition Maintenance"),
    icons: getToolIcons("partman", write("Run Partition Maintenance")),
    handler: async (params: unknown, context: RequestContext) => {
      try {
        const { parentTable, analyze } =
          PartmanRunMaintenanceSchema.parse(params);
        const partmanSchema = await getPartmanSchema(adapter);
        if (parentTable !== undefined) {
          return await runSingleMaintenance(
            adapter,
            partmanSchema,
            parentTable,
            analyze,
            context,
          );
        }
        return await runAllMaintenance(adapter, partmanSchema, analyze, context);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_partman_run_maintenance",
        });
      }
    },
  };
}
