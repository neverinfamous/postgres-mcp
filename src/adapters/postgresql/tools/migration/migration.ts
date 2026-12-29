/**
 * PostgreSQL Migration Tools — Schema Version Tracking
 *
 * Migration init, record, and apply tools.
 * 3 tools total.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { QueryError, TransactionError } from "../../../../types/index.js";
import { idempotent, write, destructive } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  formatHandlerErrorResponse,
  formatPostgresError,
  getPgSqlState,
} from "../core/error-helpers.js";
import { sanitizeIdentifier } from "../../../../utils/identifiers.js";
import { logger } from "../../../../utils/logger.js";
import { sanitizeLogText } from "../../../../utils/log-sanitizer.js";
import { asNullableNumber } from "../../../../utils/type-guards.js";
import {
  buildProgressContext,
  sendProgress,
} from "../../../../utils/progress-utils.js";
import {
  MigrationInitSchemaBase,
  MigrationInitSchema,
  MigrationRecordSchemaBase,
  MigrationRecordSchema,
  MigrationApplySchemaBase,
  MigrationApplySchema,
  MigrationInitOutputSchema,
  MigrationRecordOutputSchema,
  MigrationApplyOutputSchema,
} from "../../schemas/index.js";
import {
  TRACKING_TABLE,
  buildCreateTrackingTableSql,
  ensureTrackingTable,
  checkDuplicateHash,
  formatRecord,
} from "./helpers.js";

// pg_migration_init

export function createMigrationInitTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = idempotent("Initialize Migration Tracking");
  return {
    name: "pg_migration_init",
    description:
      "Initialize or verify the schema version tracking table (_mcp_schema_versions). " +
      "Idempotent — safe to call repeatedly. Returns current tracking state.",
    group: "migration",
    inputSchema: MigrationInitSchemaBase,
    outputSchema: MigrationInitOutputSchema,
    annotations,
    icons: getToolIcons("migration", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = MigrationInitSchema.parse(params);
        const targetSchema = parsed.schema ?? "public";

        const sanitizedSchema = sanitizeIdentifier(targetSchema);

        const qualifiedTable = `${sanitizedSchema}."${TRACKING_TABLE}"`;

        const check = await adapter.executeQuery(
          `SELECT EXISTS (
          SELECT 1 FROM pg_tables
          WHERE schemaname = $1 AND tablename = $2
        ) AS "table_exists"`,
          [targetSchema, TRACKING_TABLE],
        );
        const firstRow = (check.rows ?? [])[0];
        const existed = firstRow?.["table_exists"] === true;

        if (!existed) {
          await adapter.executeQuery(
            buildCreateTrackingTableSql(qualifiedTable),
          );
        }

        const countResult = await adapter.executeQuery(
          `SELECT COUNT(*)::int AS count FROM ${qualifiedTable}`,
        );
        const countRow = (countResult.rows ?? [])[0];
        const existingRecords = asNullableNumber(countRow?.["count"]) ?? 0;

        return {
          success: true,
          tableCreated: !existed,
          tableName: qualifiedTable,
          existingRecords,
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_migration_init",
        });
      }
    },
  };
}

// pg_migration_record

export function createMigrationRecordTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = write("Record Migration");
  return {
    name: "pg_migration_record",
    description:
      "Record a migration in the schema version tracking table with status 'recorded' (metadata only, SQL not executed). " +
      "Use pg_migration_apply instead to execute SQL and record with status 'applied'. " +
      "Auto-provisions the tracking table on first use. " +
      "Computes SHA-256 hash for idempotency detection.",
    group: "migration",
    inputSchema: MigrationRecordSchemaBase,
    outputSchema: MigrationRecordOutputSchema,
    annotations,
    icons: getToolIcons("migration", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = MigrationRecordSchema.parse(params);
        const targetSchema = parsed.schema ?? "public";
        const sanitizedSchema = sanitizeIdentifier(targetSchema);
        const qualifiedTable = `${sanitizedSchema}."${TRACKING_TABLE}"`;

        await ensureTrackingTable(adapter, targetSchema);

        const { migrationHash, duplicateError } = await checkDuplicateHash(
          adapter,
          parsed.migrationSql,
          qualifiedTable,
        );
        if (duplicateError) return duplicateError;

        const result = await adapter.executeQuery(
          `INSERT INTO ${qualifiedTable}
         (version, description, applied_by, migration_hash, migration_sql, source_system, rollback_sql, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'recorded')
         RETURNING *`,
          [
            parsed.version,
            parsed.description ?? null,
            parsed.appliedBy ?? null,
            migrationHash,
            parsed.migrationSql,
            parsed.sourceSystem ?? null,
            parsed.rollbackSql ?? null,
          ],
        );

        const resultRows = result.rows ?? [];
        if (resultRows.length === 0) {
          return formatHandlerErrorResponse(
            new Error("Failed to insert migration record."),
            { tool: "pg_migration_record" },
          );
        }
        const row = resultRows[0] ?? {};
        return {
          success: true,
          record: formatRecord(row),
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_migration_record",
        });
      }
    },
  };
}

// pg_migration_apply

async function recordMigrationFailure(
  adapter: PostgresAdapter,
  qualifiedTable: string,
  parsed: ReturnType<typeof MigrationApplySchema.parse>,
  migrationHash: string,
  message: string,
): Promise<boolean> {
  try {
    await adapter.executeQuery(
      `INSERT INTO ${qualifiedTable}
       (version, description, applied_by, migration_hash, migration_sql, source_system, rollback_sql, status, error_information)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'failed', $8)`,
      [
        parsed.version,
        parsed.description ?? null,
        parsed.appliedBy ?? null,
        migrationHash,
        parsed.migrationSql,
        parsed.sourceSystem ?? null,
        parsed.rollbackSql ?? null,
        message,
      ],
    );
    return true;
  } catch (recordErr: unknown) {
    logger.warn("Failed to persist migration failure record", {
      version: sanitizeLogText(parsed.version),
      error: sanitizeLogText(
        recordErr instanceof Error ? recordErr.message : String(recordErr),
      ),
    });
    return false;
  }
}

async function executeMigrationApplyTx(
  adapter: PostgresAdapter,
  qualifiedTable: string,
  parsed: ReturnType<typeof MigrationApplySchema.parse>,
  migrationHash: string,
  context: RequestContext,
): Promise<Record<string, unknown>> {
  const progress = buildProgressContext(context);
  const transactionId = await adapter.beginTransaction();
  let result: Awaited<ReturnType<typeof adapter.executeOnConnection>>;
  let commitAttempted = false;
  try {
    const client = adapter.getTransactionConnection(transactionId);
    if (!client) throw new Error("Could not acquire transaction connection");

    await sendProgress(progress, 1, 3, `Applying migration ${parsed.version}...`);
    await adapter.executeOnConnection(client, parsed.migrationSql);

    await sendProgress(progress, 2, 3, `Recording migration ${parsed.version}...`);
    result = await adapter.executeOnConnection(
      client,
      `INSERT INTO ${qualifiedTable}
       (version, description, applied_by, migration_hash, migration_sql, source_system, rollback_sql)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [
        parsed.version,
        parsed.description ?? null,
        parsed.appliedBy ?? null,
        migrationHash,
        parsed.migrationSql,
        parsed.sourceSystem ?? null,
        parsed.rollbackSql ?? null,
      ],
    );

    commitAttempted = true;
    await adapter.commitTransaction(transactionId);
  } catch (err: unknown) {
    let rolledBack = false;
    if (commitAttempted) {
      // commitTransaction synchronously deletes transactionId before awaiting COMMIT.
      rolledBack = err instanceof TransactionError || getPgSqlState(err) !== undefined;
    } else {
      try {
        await adapter.rollbackTransaction(transactionId);
        rolledBack = true;
      } catch (rbErr: unknown) {
        logger.warn("Failed to rollback failed migration transaction", {
          version: sanitizeLogText(parsed.version),
          error: sanitizeLogText(
            rbErr instanceof Error ? rbErr.message : String(rbErr),
          ),
        });
      }
    }
    const message = formatPostgresError(err, { tool: "pg_migration_apply" });
    // [INVARIANT]: Must run after rollbackTransaction so the 'failed' audit row persists outside the aborted tx.
    const recorded = await recordMigrationFailure(adapter, qualifiedTable, parsed, migrationHash, message);
    const rollbackNote = rolledBack
      ? " Transaction was rolled back."
      : " Rollback outcome could not be confirmed.";
    const recordNote = recorded
      ? ""
      : " Failed to persist the 'failed' migration tracking record.";
    throw new QueryError(
      `Migration "${parsed.version}" failed: ${message}.${rollbackNote}${recordNote}`,
    );
  }

  await sendProgress(progress, 3, 3, `Migration ${parsed.version} applied`);
  adapter.invalidateSchemaCache();

  const resultRows = result.rows ?? [];
  if (resultRows.length === 0) {
    return formatHandlerErrorResponse(
      new Error("Migration was applied but failed to insert tracking record."),
      { tool: "pg_migration_apply" },
    );
  }
  return { success: true, record: formatRecord(resultRows[0] ?? {}) };
}

export function createMigrationApplyTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = destructive("Apply Migration");
  return {
    name: "pg_migration_apply",
    description:
      "Execute migration SQL and record it atomically in a single transaction. " +
      "Auto-provisions the tracking table on first use. " +
      "On failure, rolls back and records a 'failed' entry. " +
      "Use pg_migration_record instead if you only need to log an already-applied migration.",
    group: "migration",
    inputSchema: MigrationApplySchemaBase,
    outputSchema: MigrationApplyOutputSchema,
    annotations,
    icons: getToolIcons("migration", annotations),
    handler: async (params: unknown, context: RequestContext) => {
      try {
        const parsed = MigrationApplySchema.parse(params);
        const targetSchema = parsed.schema ?? "public";
        const sanitizedSchema = sanitizeIdentifier(targetSchema);
        const qualifiedTable = `${sanitizedSchema}."${TRACKING_TABLE}"`;

        await ensureTrackingTable(adapter, targetSchema);

        const { migrationHash, duplicateError } = await checkDuplicateHash(
          adapter,
          parsed.migrationSql,
          qualifiedTable,
        );
        if (duplicateError) return duplicateError;

        return await executeMigrationApplyTx(
          adapter,
          qualifiedTable,
          parsed,
          migrationHash,
          context,
        );
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_migration_apply",
        });
      }
    },
  };
}
