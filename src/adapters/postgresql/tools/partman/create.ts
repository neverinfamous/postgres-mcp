/**
 * PostgreSQL pg_partman Extension Tools - Setup & Creation
 *
 * Extension enable and partition parent creation.
 * 2 tools total.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  type ToolDefinition,
  type RequestContext,
  ValidationError,
} from "../../../../types/index.js";

import { adminIdempotent, write } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  formatHandlerErrorResponse,
  getPgSqlState,
} from "../core/error-helpers.js";
import { sanitizeLogText } from "../../../../utils/log-sanitizer.js";
import { logger } from "../../../../utils/logger.js";
import {
  PartmanCreateExtensionSchema,
  PartmanCreateExtensionSchemaBase,
  PartmanCreateParentSchema,
  PartmanCreateParentSchemaBase,
  DEPRECATED_INTERVALS,
  PartmanCreateExtensionOutputSchema,
  PartmanCreateParentOutputSchema,
} from "../../schemas/index.js";
import {
  getPartmanSchema,
  checkTableExists,
  formatPartmanSchemaIdent,
  sanitizePartmanStringArg,
  sanitizePartmanTableName,
} from "./helpers.js";
import { validateIdentifier } from "../../../../utils/identifiers.js";

/**
 * Enable the pg_partman extension
 */
export function createPartmanExtensionTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_partman_create_extension",
    description:
      "Enable the pg_partman extension for automated partition management. Requires superuser privileges.",
    group: "partman",
    inputSchema: PartmanCreateExtensionSchemaBase,
    outputSchema: PartmanCreateExtensionOutputSchema,
    annotations: adminIdempotent("Create Partman Extension"),
    icons: getToolIcons("partman", adminIdempotent("Create Partman Extension")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { schema } = PartmanCreateExtensionSchema.parse(params);
        const safeSchema = formatPartmanSchemaIdent(schema);
        const schemaCheck = await adapter.executeQuery(
          `SELECT 1 FROM information_schema.schemata WHERE schema_name = $1`,
          [schema],
        );
        if (!schemaCheck.rows || schemaCheck.rows.length === 0) {
          throw new ValidationError(`Schema "${schema}" does not exist.`, {
            code: "SCHEMA_NOT_FOUND",
          });
        }
        await adapter.executeQuery(
          `CREATE EXTENSION IF NOT EXISTS pg_partman WITH SCHEMA ${safeSchema}`,
        );
        return { success: true, message: "pg_partman extension enabled" };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_partman_create_extension",
        });
      }
    },
  };
}

type CreateParentInput = ReturnType<typeof PartmanCreateParentSchema.parse>;

function buildCreateParentArgs(
  validatedParentTable: string,
  validatedControlColumn: string,
  validatedInterval: string,
  parsed: CreateParentInput,
): string[] {
  const safeParent = sanitizePartmanTableName(validatedParentTable);
  validateIdentifier(validatedControlColumn);
  const safeInterval = sanitizePartmanStringArg(validatedInterval, "interval");
  const args: string[] = [
    `p_parent_table := '${safeParent}'`,
    `p_control := '${validatedControlColumn}'`,
    `p_interval := '${safeInterval}'`,
  ];
  if (parsed.premake !== undefined && !isNaN(parsed.premake)) {
    if (
      !Number.isSafeInteger(parsed.premake) ||
      parsed.premake < 0 ||
      parsed.premake > 1_000
    ) {
      throw new ValidationError("premake must be an integer between 0 and 1000");
    }
    args.push(`p_premake := ${String(parsed.premake)}`);
  }
  if (parsed.startPartition !== undefined) {
    if (parsed.startPartition.toLowerCase() === "now") {
      args.push(`p_start_partition := NOW()::text`);
    } else {
      const safeStart = sanitizePartmanStringArg(
        parsed.startPartition,
        "startPartition",
      );
      args.push(`p_start_partition := '${safeStart}'`);
    }
  }
  if (parsed.templateTable !== undefined) {
    const safeTemplate = sanitizePartmanTableName(parsed.templateTable);
    args.push(`p_template_table := '${safeTemplate}'`);
  }
  if (parsed.epochType !== undefined) {
    const safeEpoch = sanitizePartmanStringArg(parsed.epochType, "epochType");
    args.push(`p_epoch := '${safeEpoch}'`);
  }
  if (parsed.defaultPartition !== undefined) {
    args.push(`p_default_table := ${parsed.defaultPartition ? "true" : "false"}`);
  }
  return args;
}

function wrapCreateParentError(
  e: unknown,
  partmanSchema: string,
  validatedParentTable: string,
  validatedControlColumn: string,
  validatedInterval: string,
): never {
  const sqlState = getPgSqlState(e);
  const errorMsg = e instanceof Error ? e.message : String(e);
  if (sqlState === "23505" || errorMsg.includes("duplicate key") || errorMsg.includes("already exists in part_config")) {
    throw new ValidationError(
      `Table '${validatedParentTable}' is already managed by pg_partman.`,
      { hint: `Use pg_partman_show_config to view existing configuration. To recreate: use pg_partman_undo_partition first, or if the table was dropped, clean up with: DELETE FROM ${partmanSchema}.part_config WHERE parent_table = '${validatedParentTable}';` },
    );
  }
  if (sqlState === "42P01" || (errorMsg.includes("does not exist") && errorMsg.includes("relation"))) {
    throw new ValidationError(
      `Table '${validatedParentTable}' does not exist. Create the parent table first with appropriate columns, then call pg_partman_create_parent.`,
      undefined,
      e instanceof Error ? { cause: e } : undefined,
    );
  }
  if (errorMsg.includes("Unable to find given parent table")) {
    throw new ValidationError(
      `Table '${validatedParentTable}' does not exist. Create the parent table first with PARTITION BY clause, then call pg_partman_create_parent.`,
      undefined,
      e instanceof Error ? { cause: e } : undefined,
    );
  }
  if (errorMsg.includes("is not partitioned")) {
    throw new ValidationError(`Table '${validatedParentTable}' is not a partitioned table.`, {
      hint: "Create the table with PARTITION BY clause. Example: CREATE TABLE events (ts TIMESTAMPTZ NOT NULL, ...) PARTITION BY RANGE (ts);",
    });
  }
  if (sqlState === "23502" || errorMsg.includes("cannot be null") || errorMsg.includes("NOT NULL")) {
    throw new ValidationError(`Control column '${validatedControlColumn}' must have a NOT NULL constraint.`, {
      hint: "Add NOT NULL constraint to the control column. Example: ALTER TABLE events ALTER COLUMN ts SET NOT NULL;",
    });
  }
  if (errorMsg.includes("ranged or list partitioned") || errorMsg.includes("must have created the given parent table")) {
    throw new ValidationError(`Table '${validatedParentTable}' must be created as RANGE or LIST partitioned before calling createParent.`, {
      hint: "Create the table with PARTITION BY RANGE or PARTITION BY LIST clause first. Example: CREATE TABLE events (ts TIMESTAMPTZ NOT NULL, ...) PARTITION BY RANGE (ts);",
    });
  }
  if (errorMsg.includes("invalid input syntax for type interval")) {
    throw new ValidationError(`Invalid interval format: '${validatedInterval}'.`, {
      hint: "Use PostgreSQL interval syntax. Valid examples: '1 day', '1 week', '1 month', '3 months', '1 year'. Do NOT use keywords like 'daily' or 'monthly'.",
      examples: ["1 day", "1 week", "2 weeks", "1 month", "3 months", "1 year"],
    });
  }
  throw e;
}

function lookupDeprecatedInterval(interval: string): string | undefined {
  const key = interval.toLowerCase();
  return Object.hasOwn(DEPRECATED_INTERVALS, key) ? DEPRECATED_INTERVALS[key] : undefined;
}

async function handlePartmanCreateParent(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  const parsed = PartmanCreateParentSchema.parse(params);
  const { parentTable, controlColumn, interval, premake } = parsed;

  if (!parentTable || !controlColumn || !interval) {
    const missing: string[] = [];
    if (!parentTable) missing.push("parentTable");
    if (!controlColumn) missing.push("controlColumn (or control)");
    if (!interval) missing.push("interval");
    throw new ValidationError(
      `Validation error: Missing required parameters: ${missing.join(", ")}.`,
      {
        hint: 'Example: pg_partman_create_parent({ parentTable: "public.events", controlColumn: "created_at", interval: "1 month" })',
        aliases: { control: "controlColumn" },
      },
    );
  }

  const deprecatedReplacement = lookupDeprecatedInterval(interval);
  if (deprecatedReplacement) {
    return {
      success: false,
      error: `Deprecated interval '${interval}'. Use PostgreSQL interval syntax instead: '${deprecatedReplacement}'.`,
      code: "VALIDATION_ERROR",
      category: "validation",
      recoverable: false,
      hint: "Valid examples: '1 day', '1 week', '1 month', '3 months', '1 year'. Do NOT use keywords like 'daily' or 'monthly'.",
    };
  }

  if (!(await checkTableExists(adapter, parentTable))) {
    return {
      success: false,
      error: `Table '${sanitizeLogText(parentTable)}' does not exist.`,
      code: "TABLE_NOT_FOUND",
      category: "resource",
      recoverable: false,
      suggestion:
        "Create the parent table first with appropriate columns, then call pg_partman_create_parent.",
    };
  }

  const args = buildCreateParentArgs(
    parentTable,
    controlColumn,
    interval,
    parsed,
  );
  const partmanSchema = await getPartmanSchema(adapter);
  const sql = `SELECT ${partmanSchema}.create_parent(${args.join(", ")})`;

  try {
    await adapter.executeQuery(sql);
  } catch (e: unknown) {
    wrapCreateParentError(e, partmanSchema, parentTable, controlColumn, interval);
  }

  let maintenanceRan = false;
  try {
    await adapter.executeQuery(
      `SELECT ${partmanSchema}.run_maintenance(p_parent_table := '${sanitizePartmanTableName(parentTable)}')`,
    );
    maintenanceRan = true;
  } catch (err: unknown) {
    logger.warn("Initial partman run_maintenance failed after create_parent", { module: "ADAPTER" as const, parentTable: sanitizeLogText(parentTable), error: sanitizeLogText(err instanceof Error ? err.message : String(err)) });
  }

  return {
    success: true,
    parentTable,
    controlColumn,
    interval,
    premake: premake !== undefined && !isNaN(premake) ? premake : 4,
    maintenanceRan,
    message: maintenanceRan
      ? `Partition set created for ${parentTable} on column ${controlColumn}. Initial partitions created.`
      : `Partition set registered for ${parentTable} on column ${controlColumn}. ` +
        `No child partitions created yet - pg_partman needs data or a startPartition that matches the control column type.`,
    hint: !maintenanceRan
      ? 'For DATE columns, use a date like "2024-01-01". For TIMESTAMP columns, "now" works. ' +
        "Otherwise, insert data first and run pg_partman_run_maintenance."
      : undefined,
  };
}

/**
 * Create a partition set with pg_partman
 */
export function createPartmanCreateParentTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_partman_create_parent",
    description: `Create a new partition set using pg_partman's create_parent() function.
Supports time-based and integer-based partitioning with automatic child partition creation.
The parent table must already exist before calling this function.

Partition type (time vs integer) is automatically detected from the control column's data type.
For non-timestamp/integer columns (text, uuid), use raw pg_partman SQL with timeEncoder/timeDecoder parameters.

IMPORTANT: For empty tables with no data, you MUST provide startPartition (e.g., 'now' for current date, or a specific date like '2024-01-01').
Without startPartition and data, pg_partman cannot determine where to start creating partitions.

TIP: startPartition accepts 'now' as a shorthand for the current date/time.

WARNING: startPartition creates ALL partitions from that date to current date + premake.
A startPartition far in the past (e.g., '2024-01-01' with daily intervals) creates many partitions.`,
    group: "partman",
    inputSchema: PartmanCreateParentSchemaBase,
    outputSchema: PartmanCreateParentOutputSchema,
    annotations: write("Create Partition Parent"),
    icons: getToolIcons("partman", write("Create Partition Parent")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        return await handlePartmanCreateParent(adapter, params);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_partman_create_parent",
        });
      }
    },
  };
}
