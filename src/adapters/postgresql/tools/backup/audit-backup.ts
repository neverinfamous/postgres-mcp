/**
 * PostgreSQL Audit Backup Tools
 *
 * 3 tools for managing pre-mutation backup snapshots:
 * - pg_audit_list_backups: List available snapshots (read)
 * - pg_audit_restore_backup: Restore a snapshot (admin)
 * - pg_audit_diff_backup: Compare snapshot vs live schema (read)
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly, destructive } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { runSequential } from "../../../../utils/async-helpers.js";
import {
  formatHandlerErrorResponse,
  formatPostgresError,
  getPgSqlState,
} from "../core/error-helpers.js";
import { ValidationError, QueryError } from "../../../../types/index.js";
import { validateIdentifier } from "../../../../utils/identifiers.js";
import { splitSqlStatements } from "../../../../utils/pg-sql-fragments.js";
import {
  createResponseFenceNonce,
  fenceUntrustedContent,
  redactInlineSecrets,
  sanitizeLogText,
  stripUnsafeControlChars,
} from "../../../../utils/log-sanitizer.js";
import { logger } from "../../../../utils/logger.js";
import { redactPgSqlLiterals } from "../../../../utils/pg-sql-redactor.js";
import type { BackupManager } from "../../../../audit/backup-manager.js";
import type { SnapshotMetadata } from "../../../../audit/types.js";
import {
  sendProgress,
  buildProgressContext,
} from "../../../../utils/progress-utils.js";
import {
  AuditListBackupsSchemaBase,
  AuditListBackupsSchema,
  AuditRestoreBackupSchema,
  AuditListBackupsOutputSchema,
  AuditRestoreBackupOutputSchema,
} from "../../schemas/index.js";

export { createAuditDiffBackupTool } from "./audit-backup-diff.js";

interface CompactSnapshot {
  filename: string | undefined;
  timestamp: string;
  tool: string;
  target: string;
  type: "ddl" | "ddl+data";
  rowCount?: number;
}

function toCompactSnapshot(s: SnapshotMetadata): CompactSnapshot {
  const compactSnap: CompactSnapshot = {
    filename: s.filename,
    timestamp: s.timestamp,
    tool: s.tool,
    target: s.target,
    type: s.type,
  };
  if (s.rowCount !== undefined && s.rowCount !== -1) {
    compactSnap.rowCount = s.rowCount;
  }
  return compactSnap;
}

async function handleAuditListBackups(
  backupManager: BackupManager | null,
  params: unknown,
): Promise<Record<string, unknown>> {
  if (!backupManager) {
    throw new ValidationError(
      "Audit backup not enabled. Start with --audit-log <path> --audit-backup to enable.",
    );
  }

  const parsed = AuditListBackupsSchema.parse(params);
  let snapshots = await backupManager.listSnapshots();

  if (parsed.tool) {
    snapshots = snapshots.filter((s) => s.tool === parsed.tool);
  }
  if (parsed.target) {
    const targetFilter = parsed.target.toLowerCase();
    snapshots = snapshots.filter((s) =>
      s.target.toLowerCase().includes(targetFilter),
    );
  } else if (!parsed.tool) {
    snapshots = snapshots.filter((s) => s.target !== "unknown");
  }

  if (parsed.limit !== undefined && (parsed.limit < 0 || parsed.limit > 500)) {
    throw new ValidationError(
      "limit must be between 0 (no limit, capped at 500) and 500",
    );
  }

  const totalCount = snapshots.length;
  const requestedLimit = parsed.limit ?? 20;
  const limit = requestedLimit === 0 ? 500 : requestedLimit;
  const truncated = snapshots.length > limit;
  if (truncated) {
    snapshots = snapshots.slice(0, limit);
  }

  const isCompact = parsed.compact ?? true;
  const resultSnapshots: SnapshotMetadata[] | CompactSnapshot[] = isCompact
    ? snapshots.map(toCompactSnapshot)
    : snapshots;

  return {
    success: true,
    snapshots: resultSnapshots,
    count: resultSnapshots.length,
    totalCount,
    limit,
    ...(isCompact && { compact: true }),
    ...(truncated && { truncated: true }),
  };
}

/**
 * Create pg_audit_list_backups tool — lists available pre-mutation snapshots.
 */
export function createAuditListBackupsTool(
  _adapter: PostgresAdapter,
  backupManager: BackupManager | null,
): ToolDefinition {
  return {
    name: "pg_audit_list_backups",
    description:
      "List available pre-mutation backup snapshots with metadata (tool, target, timestamp, type, size).",
    group: "backup",
    inputSchema: AuditListBackupsSchemaBase,
    outputSchema: AuditListBackupsOutputSchema,
    annotations: readOnly("Audit List Backups"),
    icons: getToolIcons("backup", readOnly("Audit List Backups")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        return await handleAuditListBackups(backupManager, params);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_audit_list_backups",
        });
      }
    },
  };
}

function skipLeadingWsAndComments(sql: string, start: number): number {
  let i = start;
  while (i < sql.length) {
    const ch = sql[i] ?? "";
    const next = sql[i + 1] ?? "";
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f") {
      i++;
      continue;
    }
    if (ch === "-" && next === "-") {
      const nl = sql.indexOf("\n", i + 2);
      i = nl === -1 ? sql.length : nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      continue;
    }
    break;
  }
  return i;
}

const ASCII_WORD_CHAR_RE = /[A-Za-z0-9_$]/;

function readAsciiWord(
  sql: string,
  start: number,
): { word: string; end: number } | null {
  const i = skipLeadingWsAndComments(sql, start);
  let end = i;
  while (end < sql.length && ASCII_WORD_CHAR_RE.test(sql[end] ?? "")) {
    end++;
  }
  if (end === i) return null;
  return { word: sql.slice(i, end).toUpperCase(), end };
}

function rewriteStatementCreateSequence(stmt: string): string {
  const t1 = readAsciiWord(stmt, 0);
  if (t1?.word !== "CREATE") return stmt;
  const t2 = readAsciiWord(stmt, t1.end);
  if (t2?.word !== "SEQUENCE") return stmt;
  const t3 = readAsciiWord(stmt, t2.end);
  if (t3?.word === "IF") {
    const t4 = readAsciiWord(stmt, t3.end);
    const t5 = t4 !== null ? readAsciiWord(stmt, t4.end) : null;
    if (t4?.word === "NOT" && t5?.word === "EXISTS") return stmt;
  }
  return `${stmt.slice(0, t2.end)} IF NOT EXISTS${stmt.slice(t2.end)}`;
}

function rewriteCreateSequenceIfNotExists(sql: string): string {
  return splitSqlStatements(sql)
    .map((stmt) => {
      const rewritten = rewriteStatementCreateSequence(stmt);
      return rewritten.endsWith(";") ? rewritten : `${rewritten};`;
    })
    .join("\n");
}

function prepareRestoreSql(
  snapshotDdl: string,
  snapshotData: string | undefined,
  originalSchema: string,
  originalTarget: string,
  restoreAs: string | undefined,
): { ddl: string; dataStatements: string | undefined } {
  validateIdentifier(originalSchema);
  validateIdentifier(originalTarget);
  const originalQualified = `"${originalSchema}"."${originalTarget}"`;

  if (restoreAs !== undefined) {
    validateIdentifier(restoreAs);
    const restoreQualified = `"${originalSchema}"."${restoreAs}"`;
    let ddl = snapshotDdl.replaceAll(originalQualified, restoreQualified);
    const safeOriginalTarget = originalTarget.replace(
      /[.*+?^${}()|[\]\\]/g,
      "\\$&",
    );
    const seqPattern1 = new RegExp(`(?<=")${safeOriginalTarget}_id_seq([0-9]*)(?=")`, "g");
    const seqPattern2 = new RegExp(`(?<=")${safeOriginalTarget}_seq([0-9]*)(?=")`, "g");
    ddl = ddl.replace(
      seqPattern1,
      (_m, suffix: string) => `${restoreAs}_id_seq${suffix}`,
    );
    ddl = ddl.replace(
      seqPattern2,
      (_m, suffix: string) => `${restoreAs}_seq${suffix}`,
    );

    const dataStatements = snapshotData?.replaceAll(
      originalQualified,
      restoreQualified,
    );
    return { ddl, dataStatements };
  }

  const rewrittenSnapshotDdl = rewriteCreateSequenceIfNotExists(snapshotDdl);
  const ddl =
    `DROP TABLE IF EXISTS ${originalQualified} CASCADE;\n` +
    `DROP VIEW IF EXISTS ${originalQualified} CASCADE;\n` +
    `DROP MATERIALIZED VIEW IF EXISTS ${originalQualified} CASCADE;\n` +
    `DROP SEQUENCE IF EXISTS ${originalQualified} CASCADE;\n` +
    `DROP SEQUENCE IF EXISTS "${originalSchema}"."${originalTarget}_id_seq" CASCADE;\n` +
    `DROP SEQUENCE IF EXISTS "${originalSchema}"."${originalTarget}_seq" CASCADE;\n` +
    rewrittenSnapshotDdl;
  return { ddl, dataStatements: snapshotData };
}

async function executeRestoreStatements(
  adapter: PostgresAdapter,
  client: NonNullable<ReturnType<PostgresAdapter["getTransactionConnection"]>>,
  statements: readonly string[],
  progress: ReturnType<typeof buildProgressContext>,
): Promise<void> {
  if (statements.length === 0) return;
  await sendProgress(progress, 2, 4, "Restoring data...");
  let executed = 0;
  await runSequential(statements, async (stmt) => {
    if (progress?.signal?.aborted === true) {
      throw new ValidationError("Restore cancelled by client");
    }
    await adapter.executeOnConnection(client, stmt);
    executed += 1;
    if (statements.length > 10 && executed % 10 === 0) {
      await sendProgress(
        progress,
        2,
        4,
        `Restoring data (${String(executed)}/${String(statements.length)} statements)...`,
      );
    }
  });
}

async function executeRestoreTransaction(
  adapter: PostgresAdapter,
  context: RequestContext,
  ddl: string,
  dataStatements: string | undefined,
  metadata: SnapshotMetadata,
  restoreAs: string | undefined,
): Promise<Record<string, unknown>> {
  const originalSchema = metadata.schema;
  const txId = await adapter.beginTransaction();
  const client = adapter.getTransactionConnection(txId);
  if (!client) {
    await adapter.rollbackTransaction(txId).catch((rollbackErr: unknown) => {
      logger.debug("Rollback failed after missing restore connection", {
        error: sanitizeLogText(
          rollbackErr instanceof Error
            ? rollbackErr.message
            : String(rollbackErr),
        ),
      });
    });
    throw new ValidationError(
      "Restore failed: unable to acquire dedicated transaction connection",
    );
  }
  let commitAttempted = false;
  try {
    const progress = buildProgressContext(context);
    await sendProgress(progress, 1, 4, "Restoring schema...");
    await adapter.executeOnConnection(client, ddl);

    const statements = dataStatements ? splitSqlStatements(dataStatements) : [];
    await executeRestoreStatements(adapter, client, statements, progress);

    await sendProgress(progress, 3, 4, "Committing transaction...");
    commitAttempted = true;
    await adapter.commitTransaction(txId);
    await sendProgress(progress, 4, 4, "Restore complete");

    adapter.invalidateTableCache(restoreAs ?? metadata.target, originalSchema);

    return {
      success: true,
      restored: true,
      metadata,
      ddlExecuted: true,
      dataRowsInserted: statements.length,
      ...(restoreAs !== undefined && {
        restoreAs,
        hint:
          `Restored as "${originalSchema}"."${restoreAs}". ` +
          "Use pg_read_query to compare with the live table, then merge needed rows.",
      }),
    };
  } catch (restoreErr: unknown) {
    if (!commitAttempted) {
      try {
        await adapter.rollbackTransaction(txId);
      } catch (rollbackErr: unknown) {
        logger.debug("Rollback failed during restore error recovery", {
          error: sanitizeLogText(
            rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
          ),
        });
      }
    }
    const msg = formatPostgresError(restoreErr, {
      tool: "pg_audit_restore_backup",
    });
    const sqlState = getPgSqlState(restoreErr);
    if (sqlState === "42P07" || sqlState === "42710") {
      const err = new ValidationError(
        `Restore failed: Table '${restoreAs ?? metadata.target}' already exists.`,
      );
      Object.assign(err, { code: "OBJECT_ALREADY_EXISTS" });
      throw err;
    }
    throw new ValidationError(`Restore failed: ${msg}`);
  }
}

async function handleAuditRestoreBackup(
  adapter: PostgresAdapter,
  backupManager: BackupManager | null,
  params: unknown,
  context: RequestContext,
): Promise<Record<string, unknown>> {
  if (!backupManager) {
    throw new ValidationError(
      "Audit backup not enabled. Start with --audit-log <path> --audit-backup to enable.",
    );
  }

  const parsed = AuditRestoreBackupSchema.parse(params);
  if (!parsed.filename) {
    throw new ValidationError("filename parameter is required");
  }
  if (!parsed.dryRun && !parsed.restoreAs && !parsed.confirm) {
    throw new ValidationError(
      "confirm: true is required for in-place destructive restores",
    );
  }

  const snapshot = await backupManager.getSnapshot(parsed.filename);
  if (!snapshot) {
    const err = new QueryError(
      `Snapshot not found: ${sanitizeLogText(parsed.filename)}`,
    );
    Object.assign(err, { code: "RESOURCE_NOT_FOUND" });
    throw err;
  }

  const { ddl, dataStatements } = prepareRestoreSql(
    snapshot.ddl,
    snapshot.data,
    snapshot.metadata.schema,
    snapshot.metadata.target,
    parsed.restoreAs,
  );

  if (parsed.dryRun === true) {
    const nonce = createResponseFenceNonce();
    const redactedDdl = stripUnsafeControlChars(
      redactInlineSecrets(redactPgSqlLiterals(ddl.slice(0, 100_000 + 512))),
      true,
    );
    const safeDdl = fenceUntrustedContent(redactedDdl, 100_000, nonce);
    return {
      success: true,
      dryRun: true,
      metadata: snapshot.metadata,
      ddl: safeDdl,
      ...(dataStatements !== undefined && {
        dataStatements: splitSqlStatements(dataStatements).length,
      }),
      ...(parsed.restoreAs !== undefined && { restoreAs: parsed.restoreAs }),
    };
  }

  return executeRestoreTransaction(
    adapter,
    context,
    ddl,
    dataStatements,
    snapshot.metadata,
    parsed.restoreAs,
  );
}

/**
 * Create pg_audit_restore_backup tool — restores DDL and optional data INSERTs from a snapshot.
 */
export function createAuditRestoreBackupTool(
  adapter: PostgresAdapter,
  backupManager: BackupManager | null,
): ToolDefinition {
  return {
    name: "pg_audit_restore_backup",
    description:
      "Restore a pre-mutation backup snapshot. Executes the captured DDL (and optional data INSERTs) within a transaction.",
    group: "backup",
    inputSchema: AuditRestoreBackupSchema,
    outputSchema: AuditRestoreBackupOutputSchema,
    annotations: destructive("Audit Restore Backup"),
    icons: getToolIcons("backup", destructive("Audit Restore Backup")),
    handler: async (params: unknown, context: RequestContext) => {
      try {
        return await handleAuditRestoreBackup(
          adapter,
          backupManager,
          params,
          context,
        );
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_audit_restore_backup",
        });
      }
    },
  };
}
