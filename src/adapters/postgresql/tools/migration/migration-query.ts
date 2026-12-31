/**
 * PostgreSQL Migration Tools — Query & Rollback
 *
 * Migration rollback, history, and status tools.
 * 3 tools total.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { TransactionError, ValidationError } from "../../../../types/index.js";
import { readOnly, destructive } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  formatHandlerErrorResponse,
  formatPostgresError,
  getPgSqlState,
} from "../core/error-helpers.js";
import { createResponseFenceNonce, sanitizeLogText } from "../../../../utils/log-sanitizer.js";
import { logger } from "../../../../utils/logger.js";
import {
  buildProgressContext,
  sendProgress,
} from "../../../../utils/progress-utils.js";
import {
  MigrationRollbackSchemaBase,
  MigrationRollbackSchema,
  MigrationHistorySchemaBase,
  MigrationHistorySchema,
  MigrationStatusSchemaBase,
  MigrationStatusSchema,
  MigrationRollbackOutputSchema,
  MigrationHistoryOutputSchema,
  MigrationStatusOutputSchema,
} from "../../schemas/index.js";
import { sanitizeIdentifier } from "../../../../utils/identifiers.js";
import {
  asNullableIsoString,
  asNullableNumber,
  asNullableString,
  asNumber,
  asString,
} from "../../../../utils/type-guards.js";
import {
  TRACKING_TABLE,
  assertMigrationSchemaExists,
  fenceMigrationField,
  fenceRollbackSql,
  formatRecord,
  resolveMigrationSchema,
} from "./helpers.js";

// pg_migration_rollback

async function executeRollbackTransaction(
  adapter: PostgresAdapter,
  qualifiedTable: string,
  row: Record<string, unknown>,
  rowId: number,
  rowVersion: string,
  rollbackSql: string,
  context: RequestContext,
): Promise<Record<string, unknown>> {
  const progress = buildProgressContext(context);
  const transactionId = await adapter.beginTransaction();
  let commitAttempted = false;
  try {
    const client = adapter.getTransactionConnection(transactionId);
    if (!client) throw new Error("Could not acquire transaction connection");

    await sendProgress(progress, 1, 3, `Rolling back migration ${rowVersion}...`);
    await adapter.executeOnConnection(client, rollbackSql);
    await sendProgress(progress, 2, 3, "Updating migration status...");
    await adapter.executeOnConnection(
      client,
      `UPDATE ${qualifiedTable} SET status = 'rolled_back' WHERE id = $1`,
      [rowId],
    );
    commitAttempted = true;
    await adapter.commitTransaction(transactionId);
  } catch (err: unknown) {
    let rolledBack = false;
    if (commitAttempted) {
      // [INVARIANT]: commitTransaction synchronously deletes transactionId before awaiting COMMIT, so infer rollback from TransactionError or a PG SQLSTATE.
      rolledBack = err instanceof TransactionError || getPgSqlState(err) !== undefined;
    } else {
      try {
        await adapter.rollbackTransaction(transactionId);
        rolledBack = true;
      } catch (rollbackErr: unknown) {
        logger.warn("Best-effort migration rollback failed", { module: "ADAPTER" as const, transactionId, error: sanitizeLogText(rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)) });
      }
    }
    const formatted = formatPostgresError(err, { tool: "pg_migration_rollback" });
    const trimmedMsg = formatted.endsWith(".") ? formatted.slice(0, -1) : formatted;
    const fencedVer = fenceMigrationField(rowVersion, 256, createResponseFenceNonce());
    throw new ValidationError(
      `Rollback failed for migration "${fencedVer}" (id: ${String(rowId)}): ${trimmedMsg}.${rolledBack ? " Transaction was rolled back." : " Rollback outcome could not be confirmed."}`,
    );
  }

  await sendProgress(progress, 3, 3, `Migration ${rowVersion} rolled back`);
  adapter.invalidateSchemaCache();

  const nonce = createResponseFenceNonce();
  return {
    success: true,
    dryRun: false,
    rollbackSql: fenceRollbackSql(rollbackSql, nonce),
    record: { ...formatRecord(row, nonce), status: "rolled_back" },
  };
}

async function findMigrationForRollback(
  adapter: PostgresAdapter,
  qualifiedTable: string,
  parsed: ReturnType<typeof MigrationRollbackSchema.parse>,
): Promise<
  | { found: false; response: Record<string, unknown> }
  | { found: true; row: Record<string, unknown>; rowId: number; rowVersion: string; rollbackSql: string }
> {
  if (parsed.id === undefined && parsed.version === undefined) {
    throw new ValidationError(
      "Either 'id' or 'version' is required to identify the migration to roll back.",
    );
  }

  const whereClause = parsed.id !== undefined ? "id = $1" : "version = $1";
  const whereValue = parsed.id ?? parsed.version;
  const findResult = await adapter.executeQuery(
    `SELECT * FROM ${qualifiedTable} WHERE ${whereClause} ORDER BY id DESC LIMIT 1`,
    [whereValue],
  );

  const findRows = findResult.rows ?? [];
  if (findRows.length === 0) {
    const identifier =
      parsed.id !== undefined
        ? `id ${String(parsed.id)}`
        : `version "${parsed.version ?? ""}"`;
    return {
      found: false,
      response: {
        success: false,
        error: `Migration not found: ${sanitizeLogText(identifier)}`,
        code: "NOT_FOUND",
        category: "validation",
        recoverable: true,
      },
    };
  }

  const row = findRows[0] ?? {};
  const rowId = asNumber(row["id"]);
  const rowVersion = asString(row["version"]);
  const rowStatus = asString(row["status"]);
  const rollbackSql = asNullableString(row["rollback_sql"]);

  if (rowStatus === "rolled_back") {
    const safeVersion = fenceMigrationField(rowVersion, 256, createResponseFenceNonce());
    throw new ValidationError(
      `Migration "${safeVersion}" (id: ${String(rowId)}) has already been rolled back.`,
    );
  }
  if (rowStatus !== "applied") {
    const nonce = createResponseFenceNonce();
    const safeVersion = fenceMigrationField(rowVersion, 256, nonce);
    const safeStatus = fenceMigrationField(rowStatus, 64, nonce);
    throw new ValidationError(
      `Migration "${safeVersion}" (id: ${String(rowId)}) has status "${safeStatus}" and cannot be rolled back; only "applied" migrations may execute rollback SQL.`,
    );
  }
  if (rollbackSql === null) {
    const safeVersion = fenceMigrationField(rowVersion, 256, createResponseFenceNonce());
    throw new ValidationError(
      `Migration "${safeVersion}" (id: ${String(rowId)}) has no rollback SQL stored. Manual rollback required.`,
    );
  }

  return { found: true, row, rowId, rowVersion, rollbackSql };
}

async function handleMigrationRollback(
  adapter: PostgresAdapter,
  params: unknown,
  context: RequestContext,
): Promise<Record<string, unknown>> {
  const parsed = MigrationRollbackSchema.parse(params);
  const targetSchema = resolveMigrationSchema(parsed.schema);
  const sanitizedSchema = sanitizeIdentifier(targetSchema);
  const qualifiedTable = `${sanitizedSchema}."${TRACKING_TABLE}"`;

  await assertMigrationSchemaExists(adapter, targetSchema);

  const tableCheck = await adapter.executeQuery(
    `SELECT EXISTS (
      SELECT 1 FROM pg_tables
      WHERE schemaname = $1 AND tablename = $2
    ) AS "table_exists"`,
    [targetSchema, TRACKING_TABLE],
  );
  if (tableCheck.rows?.[0]?.["table_exists"] !== true) {
    return {
      success: false,
      error: `Migration tracking table "${sanitizeLogText(targetSchema)}.${TRACKING_TABLE}" does not exist.`,
      code: "NOT_FOUND",
      category: "query",
      recoverable: false,
      suggestion: "No migrations have been applied yet.",
    };
  }

  const lookup = await findMigrationForRollback(adapter, qualifiedTable, parsed);
  if (!lookup.found) return lookup.response;

  const { row, rowId, rowVersion, rollbackSql } = lookup;
  if (parsed.dryRun === true) {
    const nonce = createResponseFenceNonce();
    return {
      success: true,
      dryRun: true,
      rollbackSql: fenceRollbackSql(rollbackSql, nonce),
      record: formatRecord(row, nonce),
    };
  }

  return executeRollbackTransaction(
    adapter,
    qualifiedTable,
    row,
    rowId,
    rowVersion,
    rollbackSql,
    context,
  );
}

export function createMigrationRollbackTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = destructive("Roll Back Migration");
  return {
    name: "pg_migration_rollback",
    description:
      "Roll back a specific applied migration by ID or version. " +
      "Only migrations with status 'applied' may be rolled back. " +
      "Executes the stored rollback_sql in a transaction and updates status to 'rolled_back'. " +
      "Use dryRun: true to preview the rollback SQL without executing.",
    group: "migration",
    inputSchema: MigrationRollbackSchemaBase,
    outputSchema: MigrationRollbackOutputSchema,
    annotations,
    icons: getToolIcons("migration", annotations),
    handler: async (params: unknown, context: RequestContext) => {
      try {
        return await handleMigrationRollback(adapter, params, context);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_migration_rollback",
        });
      }
    },
  };
}

// pg_migration_history

async function handleMigrationHistory(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  const parsed = MigrationHistorySchema.parse(params);
  const targetSchema = resolveMigrationSchema(parsed.schema);
  const sanitizedSchema = sanitizeIdentifier(targetSchema);
  const qualifiedTable = `${sanitizedSchema}."${TRACKING_TABLE}"`;

  const limit = parsed.limit ?? 50;
  const offset = parsed.offset ?? 0;

  await assertMigrationSchemaExists(adapter, targetSchema);

  const tableCheck = await adapter.executeQuery(
    `SELECT EXISTS (
      SELECT 1 FROM pg_tables
      WHERE schemaname = $1 AND tablename = $2
    ) AS "table_exists"`,
    [targetSchema, TRACKING_TABLE],
  );
  const tableExists = (tableCheck.rows ?? [])[0]?.["table_exists"] === true;
  if (!tableExists) {
    return { success: true, records: [], total: 0, limit, offset };
  }

  const conditions: string[] = [];
  const values: unknown[] = [];
  let paramIdx = 1;

  if (parsed.status != null) {
    conditions.push(`status = $${String(paramIdx)}`);
    paramIdx++;
    values.push(parsed.status);
  }
  if (parsed.sourceSystem != null) {
    conditions.push(`source_system = $${String(paramIdx)}`);
    paramIdx++;
    values.push(parsed.sourceSystem);
  }

  const whereClause =
    conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  const limitIdx = String(paramIdx);
  paramIdx++;
  const offsetIdx = String(paramIdx);
  const [countResult, dataResult] = await Promise.all([
    adapter.executeQuery(
      `SELECT COUNT(*)::int AS count FROM ${qualifiedTable} ${whereClause}`,
      values.length > 0 ? values : undefined,
    ),
    adapter.executeQuery(
      `SELECT id, version, description, applied_at, applied_by,
            migration_hash, source_system, rollback_sql IS NOT NULL AS has_rollback, status, error_information
     FROM ${qualifiedTable}
     ${whereClause}
     ORDER BY applied_at DESC, id DESC
     LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      [...values, limit, offset],
    ),
  ]);
  const countRow = (countResult.rows ?? [])[0];
  const total = asNullableNumber(countRow?.["count"]) ?? 0;

  const nonce = createResponseFenceNonce();
  const records = (dataResult.rows ?? []).map((row) => formatRecord(row, nonce));
  return { success: true, records, total, limit, offset };
}

export function createMigrationHistoryTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = readOnly("Migration History");
  return {
    name: "pg_migration_history",
    description:
      "Query migration history with optional filtering by status and source system. " +
      "Returns paginated results ordered by applied_at descending.",
    group: "migration",
    inputSchema: MigrationHistorySchemaBase,
    outputSchema: MigrationHistoryOutputSchema,
    annotations,
    icons: getToolIcons("migration", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        return await handleMigrationHistory(adapter, params);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_migration_history",
        });
      }
    },
  };
}

// pg_migration_status

async function fetchMigrationStatusSummary(
  adapter: PostgresAdapter,
  qualifiedTable: string,
): Promise<Record<string, unknown>> {
  const [statsResult, latestResult, systemsResult] = await Promise.all([
    adapter.executeQuery(
      `SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE status = 'applied')::int AS applied,
        COUNT(*) FILTER (WHERE status = 'recorded')::int AS recorded,
        COUNT(*) FILTER (WHERE status = 'rolled_back')::int AS rolled_back,
        COUNT(*) FILTER (WHERE status = 'failed')::int AS failed
      FROM ${qualifiedTable}`,
    ),
    adapter.executeQuery(
      `SELECT version, applied_at FROM ${qualifiedTable}
       WHERE status = 'applied'
       ORDER BY applied_at DESC, id DESC LIMIT 1`,
    ),
    adapter.executeQuery(
      `SELECT DISTINCT source_system FROM ${qualifiedTable}
       WHERE source_system IS NOT NULL
       ORDER BY source_system`,
    ),
  ]);
  const statsRow = (statsResult.rows ?? [])[0] ?? {};
  const latestRow = (latestResult.rows ?? [])[0];
  const nonce = createResponseFenceNonce();
  const sourceSystems = (systemsResult.rows ?? []).map((r) =>
    fenceMigrationField(asString(r["source_system"]), 128, nonce),
  );

  const latestAppliedAt =
    latestRow == null
      ? null
      : (asNullableIsoString(latestRow["applied_at"]) ??
        asNullableString(latestRow["applied_at"]) ??
        "");

  return {
    success: true,
    initialized: true,
    latestVersion:
      latestRow != null
        ? fenceMigrationField(asString(latestRow["version"]), 128, nonce)
        : null,
    latestAppliedAt,
    counts: {
      total: asNumber(statsRow["total"]),
      applied: asNumber(statsRow["applied"]),
      recorded: asNullableNumber(statsRow["recorded"]) ?? 0,
      rolledBack: asNumber(statsRow["rolled_back"]),
      failed: asNumber(statsRow["failed"]),
    },
    sourceSystems,
  };
}

async function handleMigrationStatus(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  const parsed = MigrationStatusSchema.parse(params);
  const targetSchema = resolveMigrationSchema(parsed.schema);
  const sanitizedSchema = sanitizeIdentifier(targetSchema);

  await assertMigrationSchemaExists(adapter, targetSchema);

  const check = await adapter.executeQuery(
    `SELECT EXISTS (
      SELECT 1 FROM pg_tables
      WHERE schemaname = $1 AND tablename = $2
    ) AS "table_exists"`,
    [targetSchema, TRACKING_TABLE],
  );
  const firstRow = (check.rows ?? [])[0];
  const tableExists = firstRow?.["table_exists"] === true;

  if (!tableExists) {
    return {
      success: true,
      initialized: false,
      latestVersion: null,
      latestAppliedAt: null,
      counts: {
        total: 0,
        applied: 0,
        recorded: 0,
        rolledBack: 0,
        failed: 0,
      },
      sourceSystems: [],
    };
  }

  const qualifiedTable = `${sanitizedSchema}."${TRACKING_TABLE}"`;

  return fetchMigrationStatusSummary(adapter, qualifiedTable);
}

export function createMigrationStatusTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = readOnly("Migration Status");
  return {
    name: "pg_migration_status",
    description:
      "Get current migration tracking status: latest version, counts by status, " +
      "and list of source systems. Returns initialized: false if tracking table doesn't exist.",
    group: "migration",
    inputSchema: MigrationStatusSchemaBase,
    outputSchema: MigrationStatusOutputSchema,
    annotations,
    icons: getToolIcons("migration", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        return await handleMigrationStatus(adapter, params);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_migration_status",
        });
      }
    },
  };
}
