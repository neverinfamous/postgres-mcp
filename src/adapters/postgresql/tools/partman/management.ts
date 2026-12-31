/**
 * PostgreSQL pg_partman Extension Tools - Inspection
 *
 * [INTENT]: Inspect pg_partman child partitions and part_config entries.
 * [SIDE-EFFECT]: Executes read-only queries against `<partman>.show_partitions(...)` and `<partman>.part_config`.
 * [INVARIANT]: Validates `limit` as a safe integer in `[1, 10_000]` and sanitizes parent table identifiers.
 * 2 tools: show_partitions, show_config.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  type ToolDefinition,
  type RequestContext,
  ValidationError,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { asString } from "../../../../utils/type-guards.js";
import { createResponseFenceNonce } from "../../../../utils/log-sanitizer.js";
import {
  fenceMetadataComment,
  fenceMetadataIdentifier,
  fenceMetadataQualifiedIdentifier,
} from "../../metadata-fencing.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  PartmanShowPartitionsSchema,
  PartmanShowPartitionsSchemaBase,
  PartmanShowConfigSchema,
  PartmanShowConfigSchemaBase,
  PartmanShowPartitionsOutputSchema,
  PartmanShowConfigOutputSchema,
} from "../../schemas/index.js";
import {
  getPartmanSchema,
  DEFAULT_PARTMAN_LIMIT,
  checkTableExists,
  sanitizePartmanTableName,
  unquotePgIdentifier,
} from "./helpers.js";

function fencePartmanPartitionRow(
  row: Record<string, unknown>,
  nonce: string,
): Record<string, unknown> {
  const { _total_count: _tc, ...rest } = row;
  return {
    ...rest,
    ...(typeof rest["partition_tablename"] === "string"
      ? {
          partition_tablename: fenceMetadataQualifiedIdentifier(
            rest["partition_tablename"],
            nonce,
          ),
        }
      : {}),
    ...(typeof rest["partition_schemaname"] === "string"
      ? {
          partition_schemaname: fenceMetadataIdentifier(
            rest["partition_schemaname"],
            nonce,
          ),
        }
      : {}),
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

  const sql = `
    SELECT *, COUNT(*) OVER () AS _total_count FROM ${partmanSchema}.show_partitions(
      p_parent_table := '${safeParent}',
      p_include_default := ${String(includeDefaultVal)},
      p_order := '${orderDir}'
    )
    LIMIT ${String(limit)}
  `;

  const result = await adapter.executeQuery(sql);
  const rawRows = result.rows ?? [];
  const totalCount =
    rawRows.length > 0 ? Number(rawRows[0]?.["_total_count"] ?? rawRows.length) : 0;
  const nonce = createResponseFenceNonce();
  const partitions = rawRows.map((row) => fencePartmanPartitionRow(row, nonce));
  return {
    success: true,
    parentTable,
    partitions,
    count: partitions.length,
    truncated: totalCount > limit,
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

function fencePartConfigRow(
  config: Record<string, unknown>,
  nonce: string,
): Record<string, unknown> {
  return {
    ...config,
    ...(typeof config["parent_table"] === "string"
      ? {
          parent_table: fenceMetadataQualifiedIdentifier(
            config["parent_table"],
            nonce,
          ),
        }
      : {}),
    ...(typeof config["control"] === "string"
      ? { control: fenceMetadataIdentifier(config["control"], nonce) }
      : {}),
    ...(typeof config["template_table"] === "string"
      ? {
          template_table: fenceMetadataQualifiedIdentifier(
            config["template_table"],
            nonce,
          ),
        }
      : {}),
    ...(typeof config["partition_interval"] === "string"
      ? { partition_interval: fenceMetadataComment(config["partition_interval"], nonce) }
      : {}),
    ...(typeof config["retention"] === "string"
      ? { retention: fenceMetadataComment(config["retention"], nonce) }
      : {}),
    ...(typeof config["datetime_string"] === "string"
      ? { datetime_string: fenceMetadataComment(config["datetime_string"], nonce) }
      : {}),
    orphaned: Boolean(config["orphaned"]),
  };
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

  const rawSchemaName = unquotePgIdentifier(partmanSchema);
  const columns = await detectPartConfigColumns(adapter, rawSchemaName);
  if (columns.length === 0) {
    throw new ValidationError(
      `Unable to detect columns on ${partmanSchema}.part_config.`,
    );
  }

  const rawLimit = parsed.limit ?? DEFAULT_PARTMAN_LIMIT;
  if (!Number.isSafeInteger(rawLimit) || rawLimit < 1 || rawLimit > 10_000) {
    throw new ValidationError("limit must be an integer between 1 and 10000");
  }
  const limit = rawLimit;

  const colList = columns.map((c) => `c.${c}`).join(", ");
  let sql = `SELECT ${colList}, (to_regclass(c.parent_table) IS NULL) AS orphaned, COUNT(*) OVER () AS _total_count, COUNT(*) FILTER (WHERE to_regclass(c.parent_table) IS NULL) OVER () AS _orphaned_count FROM ${partmanSchema}.part_config c`;
  const queryParams: unknown[] = [];
  if (parsed.parentTable !== undefined) {
    sql += " WHERE c.parent_table = $1";
    queryParams.push(parsed.parentTable);
  }
  sql += ` ORDER BY c.parent_table LIMIT ${String(limit)}`;

  const result = await adapter.executeQuery(sql, queryParams);
  const rawRows = result.rows ?? [];
  const totalCount =
    rawRows.length > 0
      ? Number(rawRows[0]?.["_total_count"] ?? rawRows.length)
      : 0;
  const orphanedCount =
    rawRows.length > 0
      ? Number(rawRows[0]?.["_orphaned_count"] ?? 0)
      : 0;
  const nonce = createResponseFenceNonce();
  const configsWithStatus = rawRows.map(({ _total_count, _orphaned_count, ...config }) =>
    fencePartConfigRow(config, nonce),
  );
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
    truncated: totalCount > limit,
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
