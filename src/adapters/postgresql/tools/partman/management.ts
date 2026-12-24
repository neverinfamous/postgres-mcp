/**
 * PostgreSQL pg_partman Extension Tools - Management & Inspection
 *
 * Runtime management and partition inspection tools.
 * 3 tools: run_maintenance, show_partitions, show_config.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  type ToolDefinition,
  type RequestContext,
  ValidationError,
} from "../../../../types/index.js";
import { readOnly, write } from "../../../../utils/annotations.js";
import { runSequential } from "../../../../utils/async-helpers.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { asString } from "../../../../utils/type-guards.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { createResponseFenceNonce, fenceUntrustedContent, sanitizeLogText } from "../../../../utils/log-sanitizer.js";
import {
  buildProgressContext,
  sendProgress,
} from "../../../../utils/progress-utils.js";
import {
  PartmanRunMaintenanceSchema,
  PartmanRunMaintenanceSchemaBase,
  PartmanShowPartitionsSchema,
  PartmanShowPartitionsSchemaBase,
  PartmanShowConfigSchema,
  PartmanShowConfigSchemaBase,
  PartmanRunMaintenanceOutputSchema,
  PartmanShowPartitionsOutputSchema,
  PartmanShowConfigOutputSchema,
} from "../../schemas/index.js";
import {
  getPartmanSchema,
  DEFAULT_PARTMAN_LIMIT,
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
  if (!tableExists) {
    state.orphanedTables.push(table);
    return `Checked ${table} (orphaned)`;
  }
  try {
    const safeTable = sanitizePartmanTableName(table);
    const args: string[] = [`p_parent_table := '${safeTable}'`];
    if (analyze !== undefined) {
      args.push(`p_analyze := ${analyze ? "true" : "false"}`);
    }
    await adapter.executeQuery(`SELECT ${partmanSchema}.run_maintenance(${args.join(", ")})`);
    state.maintained.push(table);
  } catch (error: unknown) {
    const reason = cleanPgErrorMessage(error);
    if (isNoChildTablesError(reason)) {
      state.maintained.push(table);
    } else {
      state.errors.push({ table, reason: fenceUntrustedContent(sanitizeLogText(reason), 1024, nonce) });
    }
  }
  return `Maintained ${table}`;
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
  const state = { maintained: [] as string[], orphanedTables: [] as string[], errors: [] as { table: string; reason: string }[] };
  const progress = buildProgressContext(context);
  const totalConfigs = configs.length;
  let processed = 0;
  let aborted = false;

  await runSequential(configs, async (config) => {
    if (progress?.signal?.aborted === true) {
      aborted = true;
      return;
    }
    const tableExists = config["table_exists"] === undefined ? true : Boolean(config["table_exists"]);
    const msg = await maintainPartitionConfig(adapter, partmanSchema, asString(config["parent_table"]), tableExists, analyze, state, nonce);
    processed += 1;
    await sendProgress(progress, processed, totalConfigs, msg);
  });

  const { maintained, orphanedTables, errors } = state;
  const unprocessed = Math.max(0, totalConfigs - processed);
  const skippedCount = orphanedTables.length + errors.length;
  const allFailed = !aborted && maintained.length === 0 && skippedCount > 0;
  const partial = (maintained.length > 0 && skippedCount > 0) || (aborted && unprocessed > 0);

  const result: Record<string, unknown> = {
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
        ? `Maintenance failed for all ${String(skippedCount)} partition sets due to errors.`
        : skippedCount > 0
          ? `Maintenance completed for ${String(maintained.length)} partition sets. ${String(skippedCount)} skipped (${String(orphanedTables.length)} orphaned, ${String(errors.length)} errors).`
          : `Maintenance completed for all ${String(maintained.length)} partition sets`,
  };
  return result;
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

async function handleShowPartitions(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  const parsed = PartmanShowPartitionsSchema.parse(params);
  const { parentTable, includeDefault, order } = parsed;
  const rawLimit = parsed.limit ?? DEFAULT_PARTMAN_LIMIT;
  if (!Number.isSafeInteger(rawLimit) || rawLimit < 1 || rawLimit > 10_000) {
    throw new ValidationError("limit must be an integer between 1 and 10000");
  }
  const limit = rawLimit;

  if (!parentTable) {
    throw new ValidationError(
      'parentTable parameter is required. Specify the parent table (e.g., "public.events") to list its partitions.',
      {
        hint: "Use pg_partman_show_config to list all partition sets first.",
      },
    );
  }

  const safeParent = sanitizePartmanTableName(parentTable);
  const orderDir = order === "desc" ? "DESC" : "ASC";
  const includeDefaultVal = includeDefault === true;
  const partmanSchema = await getPartmanSchema(adapter);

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
        hint: "Use pg_partman_create_parent to set up partitioning, or pg_partman_show_config to list managed tables.",
      },
    );
  }

  const applyLimit = limit > 0;
  let sql = `
    SELECT *, COUNT(*) OVER () AS _total_count FROM ${partmanSchema}.show_partitions(
      p_parent_table := '${safeParent}',
      p_include_default := ${String(includeDefaultVal)},
      p_order := '${orderDir}'
    )
  `;
  if (applyLimit) {
    sql += ` LIMIT ${String(limit)}`;
  }

  const result = await adapter.executeQuery(sql);
  const rawRows = result.rows ?? [];
  const totalCount =
    rawRows.length > 0 ? Number(rawRows[0]?.["_total_count"] ?? rawRows.length) : 0;
  const partitions = rawRows.map(({ _total_count: _tc, ...rest }) => rest);
  return {
    success: true,
    parentTable,
    partitions,
    count: partitions.length,
    truncated: applyLimit && totalCount > limit,
    totalCount,
  };
}

/**
 * Show partitions managed by pg_partman
 */
export function createPartmanShowPartitionsTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_partman_show_partitions",
    description:
      "List all child partitions for a partition set managed by pg_partman.",
    group: "partman",
    inputSchema: PartmanShowPartitionsSchemaBase,
    outputSchema: PartmanShowPartitionsOutputSchema,
    annotations: readOnly("Show Partman Partitions"),
    icons: getToolIcons("partman", readOnly("Show Partman Partitions")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        return await handleShowPartitions(adapter, params);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_partman_show_partitions",
        });
      }
    },
  };
}

async function detectPartConfigColumns(
  adapter: PostgresAdapter,
  partmanSchema: string,
): Promise<string[]> {
  const columnsResult = await adapter.executeQuery(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = 'part_config'`,
    [partmanSchema],
  );
  const availableColumns = new Set(
    (columnsResult.rows ?? []).map((r) => asString(r["column_name"])),
  );
  const baseColumns = [
    "parent_table",
    "control",
    "partition_interval",
    "partition_type",
    "premake",
    "automatic_maintenance",
    "template_table",
    "retention",
    "retention_keep_table",
    "epoch",
    "default_table",
  ];
  const columns = baseColumns.filter((c) => availableColumns.has(c));
  if (availableColumns.has("inherit_fk")) {
    columns.push("inherit_fk");
  }
  return columns;
}

async function handleShowConfig(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  const parsed = PartmanShowConfigSchema.parse(params);
  const partmanSchema = await getPartmanSchema(adapter);

  if (
    parsed.parentTable !== undefined &&
    !(await checkTableExists(adapter, parsed.parentTable))
  ) {
    throw new ValidationError(
      `Table '${parsed.parentTable}' does not exist.`,
      {
        hint: "Check that you specified the correct schema and table name.",
      },
    );
  }

  const rawSchemaName = partmanSchema.replace(/^"|"$/g, "");
  const columns = await detectPartConfigColumns(adapter, rawSchemaName);

  const rawLimit = parsed.limit ?? DEFAULT_PARTMAN_LIMIT;
  if (!Number.isSafeInteger(rawLimit) || rawLimit < 1 || rawLimit > 10_000) {
    throw new ValidationError("limit must be an integer between 1 and 10000");
  }
  const limit = rawLimit;
  const applyLimit = limit > 0;

  const colList = columns.map((c) => `c.${c}`).join(", ");
  let sql = `SELECT ${colList}, (to_regclass(c.parent_table) IS NULL) AS orphaned, COUNT(*) OVER () AS _total_count FROM ${partmanSchema}.part_config c`;
  const queryParams: unknown[] = [];
  if (parsed.parentTable !== undefined) {
    sql += " WHERE c.parent_table = $1";
    queryParams.push(parsed.parentTable);
  }
  sql += " ORDER BY c.parent_table";
  if (applyLimit) {
    sql += ` LIMIT ${String(limit)}`;
  }

  const result = await adapter.executeQuery(sql, queryParams);
  const rawRows = result.rows ?? [];
  const totalCount =
    rawRows.length > 0
      ? Number(rawRows[0]?.["_total_count"] ?? rawRows.length)
      : 0;
  const configsWithStatus = rawRows.map(({ _total_count, ...config }) => ({
    ...config,
    orphaned: Boolean(config["orphaned"]),
  }));

  const orphanedCount = configsWithStatus.filter((c) => c.orphaned).length;
  if (parsed.parentTable !== undefined && configsWithStatus.length === 0) {
    return {
      success: false,
      error: `Table '${parsed.parentTable}' is not managed by pg_partman.`,
      code: "TABLE_NOT_FOUND",
      category: "resource",
      suggestion: "Use pg_partman_create_parent to set up partitioning.",
      recoverable: false,
    };
  }

  return {
    success: true,
    configs: configsWithStatus,
    count: configsWithStatus.length,
    truncated: applyLimit && totalCount > limit,
    totalCount,
    ...(orphanedCount > 0 && {
      orphanedCount,
      hint:
        `${String(orphanedCount)} orphaned config(s) found - parent table no longer exists. ` +
        `To clean up, use raw SQL: DELETE FROM ${partmanSchema}.part_config WHERE parent_table = '<table_name>';`,
    }),
  };
}

/**
 * Show partition configuration
 */
export function createPartmanShowConfigTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_partman_show_config",
    description:
      "View the configuration for a partition set from part_config table.",
    group: "partman",
    inputSchema: PartmanShowConfigSchemaBase,
    outputSchema: PartmanShowConfigOutputSchema,
    annotations: readOnly("Show Partman Config"),
    icons: getToolIcons("partman", readOnly("Show Partman Config")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        return await handleShowConfig(adapter, params);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_partman_show_config",
        });
      }
    },
  };
}
