/**
 * PostgreSQL Core Tools — Optimistic Concurrency Control
 *
 * Implements:
 * - `pg_enable_versioning`
 * - `pg_disable_versioning`
 * - `pg_check_version`
 * - `pg_conditional_update`
 */

import { randomBytes } from "node:crypto";
import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  RequestContext,
  ToolDefinition,
} from "../../../../types/index.js";
import {
  ConflictError,
  ResourceNotFoundError,
  ValidationError,
} from "../../../../types/errors.js";
import { destructive, idempotent, readOnly, write } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  sanitizeIdentifier,
  sanitizeIdentifiers,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import { logger } from "../../../../utils/logger.js";
import { sanitizeLogText } from "../../../../utils/log-sanitizer.js";
import {
  CheckVersionOutputSchema,
  CheckVersionSchema,
  CheckVersionSchemaBase,
  ConditionalUpdateOutputSchema,
  ConditionalUpdateSchema,
  ConditionalUpdateSchemaBase,
  DisableVersioningOutputSchema,
  DisableVersioningSchema,
  DisableVersioningSchemaBase,
  EnableVersioningOutputSchema,
  EnableVersioningSchema,
  EnableVersioningSchemaBase,
} from "../../schemas/index.js";
import { formatHandlerErrorResponse } from "./error-helpers.js";
import {
  buildOccArtifactNames,
  buildParameterizedFilter,
  buildParameterizedSetClause,
  buildSelectProjection,
  buildVersionConflictOrNotFound,
  parseRowVersion,
} from "./versioning-helpers.js";

async function executeEnableVersioningDdl(
  adapter: PostgresAdapter,
  qualifiedTable: string,
  quotedColumn: string,
  quotedFn: string,
  quotedTrg: string,
): Promise<void> {
  const txId = await adapter.beginTransaction();
  let commitAttempted = false;
  try {
    const client = adapter.getTransactionConnection(txId);
    if (!client) {
      throw new Error("Transaction connection unavailable for pg_enable_versioning");
    }
    await adapter.executeOnConnection(
      client,
      `ALTER TABLE ${qualifiedTable} ADD COLUMN IF NOT EXISTS ${quotedColumn} BIGINT NOT NULL DEFAULT 1`,
    );
    const occTag = `$occ_${randomBytes(6).toString("hex")}$`;
    await adapter.executeOnConnection(
      client,
      `CREATE OR REPLACE FUNCTION ${quotedFn}() RETURNS TRIGGER LANGUAGE plpgsql AS ${occTag}
BEGIN
  -- [INVARIANT]: Compute version from OLD (not NEW) so pg_conditional_update's SET clause and this trigger never double-increment.
  NEW.${quotedColumn} := COALESCE(OLD.${quotedColumn}, 0) + 1;
  RETURN NEW;
END;
${occTag}`,
    );
    await adapter.executeOnConnection(
      client,
      `DROP TRIGGER IF EXISTS ${quotedTrg} ON ${qualifiedTable}`,
    );
    await adapter.executeOnConnection(
      client,
      `CREATE TRIGGER ${quotedTrg} BEFORE UPDATE ON ${qualifiedTable} FOR EACH ROW EXECUTE FUNCTION ${quotedFn}()`,
    );
    commitAttempted = true;
    await adapter.commitTransaction(txId);
  } catch (ddlErr: unknown) {
    if (!commitAttempted) {
      await adapter.rollbackTransaction(txId).catch((rbErr: unknown) => {
        logger.debug("Failed to roll back enable_versioning transaction", {
          error: sanitizeLogText(rbErr instanceof Error ? rbErr.message : String(rbErr)),
        });
      });
    }
    throw ddlErr;
  }
}

export function createEnableVersioningTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = idempotent("Enable OCC Versioning");
  return {
    name: "pg_enable_versioning",
    description:
      "Enable optimistic concurrency control on a table by adding an integer version column (default: _version) and a BEFORE UPDATE auto-increment trigger.",
    group: "core",
    inputSchema: EnableVersioningSchemaBase,
    outputSchema: EnableVersioningOutputSchema,
    annotations,
    icons: getToolIcons("core", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = EnableVersioningSchema.parse(params);
        const qualifiedTable = sanitizeTableName(parsed.table, parsed.schema);
        const quotedSchema = sanitizeIdentifier(parsed.schema);
        const quotedColumn = sanitizeIdentifier(parsed.column);
        const { triggerName, functionName } = buildOccArtifactNames(
          parsed.table,
          parsed.column,
        );
        const quotedFn = `${quotedSchema}.${sanitizeIdentifier(functionName)}`;
        const quotedTrg = sanitizeIdentifier(triggerName);

        const colCheck = await adapter.executeReadQuery(
          `SELECT 1 FROM information_schema.columns
           WHERE table_schema = $1 AND table_name = $2 AND column_name = $3 LIMIT 1`,
          [parsed.schema, parsed.table, parsed.column],
        );
        const alreadyEnabled = (colCheck.rows?.length ?? 0) > 0;

        await executeEnableVersioningDdl(
          adapter,
          qualifiedTable,
          quotedColumn,
          quotedFn,
          quotedTrg,
        );
        adapter.invalidateTableCache(parsed.table, parsed.schema);

        return {
          success: true,
          table: `${parsed.schema}.${parsed.table}`,
          column: parsed.column,
          triggerName,
          functionName,
          alreadyEnabled,
        };
      } catch (err: unknown) {
        return formatHandlerErrorResponse(err, {
          tool: "pg_enable_versioning",
        });
      }
    },
  };
}

export function createDisableVersioningTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = destructive("Disable OCC Versioning");
  return {
    name: "pg_disable_versioning",
    description:
      "Disable optimistic concurrency control on a table by dropping the OCC BEFORE UPDATE trigger, trigger function, and optionally the version column.",
    group: "core",
    inputSchema: DisableVersioningSchemaBase,
    outputSchema: DisableVersioningOutputSchema,
    annotations,
    icons: getToolIcons("core", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = DisableVersioningSchema.parse(params);
        const qualifiedTable = sanitizeTableName(parsed.table, parsed.schema);
        const quotedSchema = sanitizeIdentifier(parsed.schema);
        const quotedColumn = sanitizeIdentifier(parsed.column);
        const { triggerName, functionName } = buildOccArtifactNames(
          parsed.table,
          parsed.column,
        );
        const ifExistsSql = parsed.ifExists ? "IF EXISTS " : "";
        const quotedFn = `${quotedSchema}.${sanitizeIdentifier(functionName)}`;
        const quotedTrg = sanitizeIdentifier(triggerName);

        const txId = await adapter.beginTransaction();
        let commitAttempted = false;
        try {
          const client = adapter.getTransactionConnection(txId);
          if (!client) {
            throw new Error("Transaction connection unavailable for pg_disable_versioning");
          }
          await adapter.executeOnConnection(
            client,
            `DROP TRIGGER ${ifExistsSql}${quotedTrg} ON ${qualifiedTable}`,
          );
          await adapter.executeOnConnection(
            client,
            `DROP FUNCTION ${ifExistsSql}${quotedFn}()`,
          );
          if (parsed.dropColumn) {
            await adapter.executeOnConnection(
              client,
              `ALTER TABLE ${qualifiedTable} DROP COLUMN ${ifExistsSql}${quotedColumn}`,
            );
          }
          commitAttempted = true;
          await adapter.commitTransaction(txId);
          if (parsed.dropColumn) {
            adapter.invalidateTableCache(parsed.table, parsed.schema);
          }
        } catch (ddlErr: unknown) {
          if (!commitAttempted) {
            await adapter.rollbackTransaction(txId).catch((rbErr: unknown) => {
              logger.debug("Failed to roll back disable_versioning transaction", {
                error: sanitizeLogText(rbErr instanceof Error ? rbErr.message : String(rbErr)),
              });
            });
          }
          throw ddlErr;
        }

        return {
          success: true,
          table: `${parsed.schema}.${parsed.table}`,
          triggerDropped: triggerName,
          functionDropped: functionName,
          columnDropped: parsed.dropColumn,
        };
      } catch (err: unknown) {
        return formatHandlerErrorResponse(err, {
          tool: "pg_disable_versioning",
        });
      }
    },
  };
}

export function createCheckVersionTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = readOnly("Check Row Version");
  return {
    name: "pg_check_version",
    description:
      "Read the current optimistic concurrency version (and optional columns) for a uniquely identified row.",
    group: "core",
    inputSchema: CheckVersionSchemaBase,
    outputSchema: CheckVersionOutputSchema,
    annotations,
    icons: getToolIcons("core", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = CheckVersionSchema.parse(params);
        const qualifiedTable = sanitizeTableName(parsed.table, parsed.schema);
        const qualifiedLabel = `${parsed.schema}.${parsed.table}`;
        const projection = buildSelectProjection(parsed.select, parsed.column);
        const { whereClause, params: bindParams } = buildParameterizedFilter(
          parsed.filter,
          1,
        );

        const result = await adapter.executeReadQuery(
          `SELECT ${projection} FROM ${qualifiedTable} WHERE ${whereClause} LIMIT 2`,
          bindParams,
        );
        const rows = result.rows ?? [];
        if (rows.length === 0) {
          throw new ResourceNotFoundError(
            `No row matched filter in ${qualifiedLabel}`,
            { table: qualifiedLabel },
            {
              code: "ROW_NOT_FOUND",
              resourceType: "row",
              resourceName: qualifiedLabel,
            },
          );
        }
        if (rows.length > 1) {
          throw new ValidationError(
            `Filter matched multiple rows in ${qualifiedLabel}; provide a unique primary key filter`,
          );
        }

        const row = rows[0] ?? {};
        const version = parseRowVersion(row, parsed.column);
        return {
          success: true,
          table: qualifiedLabel,
          column: parsed.column,
          version,
          row,
        };
      } catch (err: unknown) {
        return formatHandlerErrorResponse(err, { tool: "pg_check_version" });
      }
    },
  };
}

async function executeConditionalUpdate(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  const parsed = ConditionalUpdateSchema.parse(params);
  if (
    typeof parsed.expectedVersion !== "number" ||
    !Number.isSafeInteger(parsed.expectedVersion) ||
    parsed.expectedVersion < 1
  ) {
    throw new ValidationError(
      "expectedVersion must be a positive safe integer (>= 1)",
    );
  }
  const expectedVersion = parsed.expectedVersion;
  const qualifiedTable = sanitizeTableName(parsed.table, parsed.schema);
  const qualifiedLabel = `${parsed.schema}.${parsed.table}`;
  const quotedVersion = sanitizeIdentifier(parsed.column);

  const setSpec = buildParameterizedSetClause(parsed.data, parsed.column, 1);
  const filterSpec = buildParameterizedFilter(
    parsed.filter,
    setSpec.nextParamIndex,
  );
  const versionParamIdx = filterSpec.nextParamIndex;
  const returningSql =
    parsed.returning && parsed.returning.length > 0
      ? parsed.returning.includes("*")
        ? "*"
        // [INVARIANT]: Always include parsed.column in custom returning projections so parseRowVersion can extract newVersion.
        : sanitizeIdentifiers(
            parsed.returning.includes(parsed.column)
              ? parsed.returning
              : [...parsed.returning, parsed.column],
          ).join(", ")
      : "*";

  const updateSql = `UPDATE ${qualifiedTable} SET ${setSpec.setClause} WHERE ${filterSpec.whereClause} AND ${quotedVersion} = $${String(versionParamIdx)} RETURNING ${returningSql}`;
  const updateRes = await adapter.executeWriteQuery(updateSql, [
    ...setSpec.params,
    ...filterSpec.params,
    expectedVersion,
  ]);

  const updatedRow = updateRes.rows?.[0];
  if (updatedRow) {
    return {
      success: true,
      updated: true,
      newVersion: parseRowVersion(updatedRow, parsed.column),
      row: updatedRow,
    };
  }

  const checkFilter = buildParameterizedFilter(parsed.filter, 1);
  const checkRes = await adapter.executeReadQuery(
    `SELECT ${quotedVersion} FROM ${qualifiedTable} WHERE ${checkFilter.whereClause} LIMIT 2`,
    checkFilter.params,
  );
  throw buildVersionConflictOrNotFound(
    checkRes.rows ?? [],
    qualifiedLabel,
    parsed.column,
    expectedVersion,
  );
}

export function createConditionalUpdateTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = write("Conditional OCC Update");
  return {
    name: "pg_conditional_update",
    description:
      "Atomically update a row only if its version matches expectedVersion, returning VERSION_CONFLICT (recoverable) when another writer modified the row first.",
    group: "core",
    inputSchema: ConditionalUpdateSchemaBase,
    outputSchema: ConditionalUpdateOutputSchema,
    annotations,
    icons: getToolIcons("core", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        return await executeConditionalUpdate(adapter, params);
      } catch (err: unknown) {
        const resp = formatHandlerErrorResponse(err, {
          tool: "pg_conditional_update",
        });
        if (err instanceof ConflictError && err.details) {
          return {
            ...resp,
            updated: false,
            ...(typeof err.details["expectedVersion"] === "number"
              ? { expectedVersion: err.details["expectedVersion"] }
              : {}),
            ...(typeof err.details["currentVersion"] === "number"
              ? { currentVersion: err.details["currentVersion"] }
              : {}),
          };
        }
        return resp;
      }
    },
  };
}

export function getVersioningTools(adapter: PostgresAdapter): ToolDefinition[] {
  return [
    createEnableVersioningTool(adapter),
    createDisableVersioningTool(adapter),
    createCheckVersionTool(adapter),
    createConditionalUpdateTool(adapter),
  ];
}
