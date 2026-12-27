/**
 * PostgreSQL Audit Backup Tools - Diff Helper & Tool
 *
 * Compares a pre-mutation backup snapshot against the live database schema
 * and optionally reports row count / storage volume drift.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  formatHandlerErrorResponse,
  getPgSqlState,
} from "../core/error-helpers.js";
import { ValidationError, QueryError } from "../../../../types/index.js";
import { logger } from "../../../../utils/logger.js";
import {
  quoteCatalogIdentifier,
  sanitizeTableName,
  validateIdentifier,
} from "../../../../utils/identifiers.js";
import type { BackupManager } from "../../../../audit/backup-manager.js";
import {
  asNullableNumber,
  asNumber,
  asString,
  isRecord,
} from "../../../../utils/type-guards.js";
import {
  createResponseFenceNonce,
  fenceUntrustedContent,
  redactInlineSecrets,
  redactPgSqlLiterals,
  sanitizeLogText,
  stripUnsafeControlChars,
} from "../../../../utils/log-sanitizer.js";
import { MAX_DUMP_DDL_CHARS, formatDefaultValue } from "./dump-helpers.js";
import {
  AuditDiffBackupSchemaBase,
  AuditDiffBackupSchema,
  AuditDiffBackupOutputSchema,
} from "../../schemas/index.js";

interface VolumeDrift {
  rowCountSnapshot?: number;
  rowCountCurrent?: number;
  sizeBytesSnapshot?: number;
  sizeBytesCurrent?: number;
  summary: string;
}

function formatPrimaryKeyLine(pkSql: string): string | undefined {
  const match = /USING btree \((.+?)\)/i.exec(pkSql);
  const pkCols = match?.[1];
  if (pkCols === undefined) {
    return undefined;
  }
  // pg_get_indexdef might not quote column names, whereas pg_dump always does.
  // Quote them here to match the snapshot DDL and avoid false positive drift.
  const quotedCols = pkCols
    .split(",")
    .map((c) => {
      const trimmed = c.trim();
      return trimmed.startsWith('"') ? trimmed : `"${trimmed}"`;
    })
    .join(", ");
  return `    PRIMARY KEY (${quotedCols})`;
}

function parseQuotedIdentAt(
  text: string,
  start: number,
): { value: string; nextIndex: number } | undefined {
  if (text[start] !== '"') return undefined;
  let value = "";
  for (let i = start + 1; i < text.length; i++) {
    const ch = text.charAt(i);
    if (ch === '"') {
      if (text[i + 1] === '"') {
        value += '"';
        i++;
        continue;
      }
      return { value, nextIndex: i + 1 };
    }
    value += ch;
  }
  return undefined;
}

const CREATE_SEQ_PREFIX_RE = /CREATE SEQUENCE IF NOT EXISTS /i;

function parseCreateSequenceTarget(
  snapshotDdl: string,
): { seqSchema: string; seqName: string } | undefined {
  const match = CREATE_SEQ_PREFIX_RE.exec(snapshotDdl);
  if (match === null) return undefined;
  const first = parseQuotedIdentAt(snapshotDdl, match.index + match[0].length);
  if (first === undefined || snapshotDdl[first.nextIndex] !== ".") {
    return undefined;
  }
  const second = parseQuotedIdentAt(snapshotDdl, first.nextIndex + 1);
  if (second === undefined) return undefined;
  return { seqSchema: first.value, seqName: second.value };
}

function prependSequenceIfNeeded(
  currentDdl: string,
  snapshotDdl: string,
  schema: string,
  target: string,
): string {
  if (!snapshotDdl.includes("CREATE SEQUENCE")) {
    return currentDdl;
  }
  const parsed = parseCreateSequenceTarget(snapshotDdl);
  if (parsed !== undefined) {
    const qSchema = `"${parsed.seqSchema.replace(/"/g, '""')}"`;
    const qName = `"${parsed.seqName.replace(/"/g, '""')}"`;
    return `CREATE SEQUENCE IF NOT EXISTS ${qSchema}.${qName};\n${currentDdl}`;
  }
  return `CREATE SEQUENCE IF NOT EXISTS "${schema}"."${target}_id_seq";\n${currentDdl}`;
}

async function fetchLiveTableDdl(
  adapter: PostgresAdapter,
  target: string,
  schema: string,
  snapshotDdl: string,
): Promise<{ objectExists: boolean; currentDdl: string }> {
  try {
    adapter.invalidateTableCache(target, schema);
    const [tableInfo, ddlInfo] = await Promise.all([
      adapter.describeTable(target, schema),
      snapshotDdl.includes("PRIMARY KEY")
        ? adapter.executeQuery(
            `SELECT
               pg_catalog.pg_get_indexdef(i.indexrelid, 0, true) AS ddl
             FROM pg_catalog.pg_class c
             JOIN pg_catalog.pg_index i ON c.oid = i.indrelid
             JOIN pg_catalog.pg_class c2 ON i.indexrelid = c2.oid
             WHERE c.relname = $1 AND c.relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = $2) AND i.indisprimary = true`,
            [target, schema],
          )
        : Promise.resolve({ rows: [] }),
    ]);
    const columns = tableInfo.columns ?? [];

    if (columns.length === 0) {
      return {
        objectExists: false,
        currentDdl: `-- Object "${schema}"."${target}" does not exist (dropped?)`,
      };
    }

    const currLines = columns.map((col) => {
      let line = `    ${quoteCatalogIdentifier(col.name)} ${col.type}`;
      if (col.defaultValue !== undefined && col.defaultValue !== null) {
        const rawDefault = formatDefaultValue(col.defaultValue).slice(
          0,
          MAX_DUMP_DDL_CHARS + 512,
        );
        line += ` DEFAULT ${rawDefault}`;
      }
      if (col.notNull ?? col.nullable === false) line += " NOT NULL";
      return line;
    });

    const pkDdlRaw = ddlInfo.rows?.[0]?.["ddl"];
    const pkSql = typeof pkDdlRaw === "string" ? pkDdlRaw : undefined;
    if (pkSql !== undefined && snapshotDdl.includes("PRIMARY KEY")) {
      const pkLine = formatPrimaryKeyLine(pkSql);
      if (pkLine !== undefined) {
        currLines.push(pkLine);
      }
    }

    const baseDdl = `CREATE TABLE ${sanitizeTableName(target, schema)} (\n${currLines.join(",\n")}\n);`;
    return {
      objectExists: true,
      currentDdl: prependSequenceIfNeeded(baseDdl, snapshotDdl, schema, target),
    };
  } catch (error: unknown) {
    const pgCode = getPgSqlState(error);
    const msg = error instanceof Error ? error.message : String(error);
    if (pgCode === "42P01" || /does not exist/i.test(msg)) {
      return {
        objectExists: false,
        currentDdl: `-- Object "${schema}"."${target}" does not exist or cannot be described`,
      };
    }
    throw error;
  }
}

function computeLineDiff(
  snapshotDdl: string,
  currentDdl: string,
): { additions: string[]; removals: string[] } {
  const snapshotLines = snapshotDdl.split("\n");
  const currentLines = currentDdl.split("\n");
  const snapshotSet = new Set(snapshotLines);
  const currentSet = new Set(currentLines);
  const additions = currentLines
    .filter((line) => !snapshotSet.has(line))
    .map((line) => line.trim());
  const removals = snapshotLines
    .filter((line) => !currentSet.has(line))
    .map((line) => line.trim());
  return { additions, removals };
}

function buildVolumeSummary(
  rowSnap: number | undefined,
  rowCurr: number | undefined,
  sizeSnap: number | undefined,
  sizeCurr: number | undefined,
): string {
  const parts: string[] = [];
  if (rowSnap !== undefined && rowCurr !== undefined) {
    if (rowCurr === 0 && rowSnap > 0) {
      parts.push(`Row count dropped from ${String(rowSnap)} → 0`);
    } else if (rowCurr !== rowSnap) {
      parts.push(
        `Row count changed from ${String(rowSnap)} → ${String(rowCurr)}`,
      );
    }
  }
  if (sizeSnap !== undefined && sizeCurr !== undefined && sizeCurr !== sizeSnap) {
    const snapMB = (sizeSnap / (1024 * 1024)).toFixed(1);
    const currMB = (sizeCurr / (1024 * 1024)).toFixed(1);
    parts.push(`Size changed from ${snapMB}MB → ${currMB}MB`);
  }
  return parts.length > 0 ? parts.join("; ") : "No volume change detected";
}

async function resolveCurrentRowCount(
  adapter: PostgresAdapter,
  schema: string,
  target: string,
  rawRowCount: unknown,
): Promise<number | undefined> {
  const rawStr = asString(rawRowCount);
  if (rawStr === "-1" || rawRowCount === -1) {
    try {
      const countRes = await adapter.executeQuery(
        `SELECT count(*)::bigint as exact_count FROM ${sanitizeTableName(target, schema)}`,
      );
      const exact = asNullableNumber(countRes.rows?.[0]?.["exact_count"]);
      return exact ?? undefined;
    } catch (err: unknown) {
      logger.debug("Exact row count fallback failed; returning undefined", {
        module: "TOOLS" as const,
        schema,
        target,
        error: sanitizeLogText(err instanceof Error ? err.message : String(err)),
      });
      return undefined;
    }
  }
  if (rawRowCount === undefined || rawRowCount === null) {
    return undefined;
  }
  const parsed = asNumber(rawRowCount, -1);
  return parsed === -1 ? undefined : Math.trunc(parsed);
}

async function computeVolumeDrift(
  adapter: PostgresAdapter,
  schema: string,
  target: string,
  rowCountSnapshot: number | undefined,
  sizeBytesSnapshot: number | undefined,
): Promise<VolumeDrift | undefined> {
  try {
    const sizeResult = await adapter.executeQuery(
      `SELECT reltuples::bigint AS row_count,
              relpages::bigint * current_setting('block_size')::bigint AS total_size_bytes
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relname = $1 AND n.nspname = $2`,
      [target, schema],
    );
    const currentStats = sizeResult.rows?.[0];
    if (!isRecord(currentStats)) {
      return undefined;
    }

    const rowSnap = rowCountSnapshot === -1 ? undefined : rowCountSnapshot;
    const rowCurr = await resolveCurrentRowCount(
      adapter,
      schema,
      target,
      currentStats["row_count"],
    );
    const sizeCurr =
      asNullableNumber(currentStats["total_size_bytes"]) ?? undefined;

    return {
      ...(rowSnap !== undefined && { rowCountSnapshot: rowSnap }),
      ...(rowCurr !== undefined && { rowCountCurrent: rowCurr }),
      ...(sizeBytesSnapshot !== undefined && { sizeBytesSnapshot }),
      ...(sizeCurr !== undefined && { sizeBytesCurrent: sizeCurr }),
      summary: buildVolumeSummary(rowSnap, rowCurr, sizeBytesSnapshot, sizeCurr),
    };
  } catch (error: unknown) {
    logger.warn("Failed to compute backup volume drift", {
      module: "TOOLS" as const,
      schema,
      target,
      error: sanitizeLogText(error instanceof Error ? error.message : String(error)),
    });
    return undefined;
  }
}

function hasVolumeChanged(drift: VolumeDrift | undefined): boolean {
  if (!drift) {
    return false;
  }
  const rowsChanged =
    drift.rowCountCurrent !== undefined &&
    drift.rowCountSnapshot !== undefined &&
    drift.rowCountCurrent !== drift.rowCountSnapshot;
  const sizeChanged =
    drift.sizeBytesCurrent !== undefined &&
    drift.sizeBytesSnapshot !== undefined &&
    drift.sizeBytesCurrent !== drift.sizeBytesSnapshot;
  return rowsChanged || sizeChanged;
}

/**
 * [INVARIANT]: Caps diff output by line count (50 compact / 500 full), per-line
 * length (`MAX_DUMP_DDL_CHARS`), and cumulative characters (`MAX_DUMP_DDL_CHARS`).
 */
function capDiffLines(lines: string[], compact: boolean): string[] {
  const maxLines = compact ? 50 : 500;
  const out: string[] = [];
  let totalChars = 0;
  for (let i = 0; i < lines.length && i < maxLines; i++) {
    const raw = lines[i] ?? "";
    const capped =
      raw.length > MAX_DUMP_DDL_CHARS
        ? `${raw.slice(0, MAX_DUMP_DDL_CHARS)}...[TRUNCATED]`
        : raw;
    if (totalChars + capped.length > MAX_DUMP_DDL_CHARS && out.length > 0) {
      out.push(`... and ${String(lines.length - i)} more`);
      return out;
    }
    out.push(capped);
    totalChars += capped.length;
  }
  if (lines.length > maxLines) {
    out.push(`... and ${String(lines.length - maxLines)} more`);
  }
  return out;
}

/**
 * [INTENT]: Redact SQL literals before inline secrets and control-char stripping
 * (preserving newlines) so multi-line literals/comments are masked prior to diffing.
 * [INVARIANT]: Output matches `log-sanitizer.ts` canonical redaction order.
 */
function redactDdlText(text: string): string {
  return stripUnsafeControlChars(
    redactInlineSecrets(redactPgSqlLiterals(text)),
    true,
  );
}

function buildDiffField(
  additions: string[],
  removals: string[],
  compact: boolean,
  nonce: string,
): { additions?: string[]; removals?: string[] } {
  const fence = (line: string): string =>
    fenceUntrustedContent(line, MAX_DUMP_DDL_CHARS, nonce);
  return {
    ...(additions.length > 0 && {
      additions: capDiffLines(additions, compact).map(fence),
    }),
    ...(removals.length > 0 && {
      removals: capDiffLines(removals, compact).map(fence),
    }),
  };
}

async function handleAuditDiffBackup(
  adapter: PostgresAdapter,
  backupManager: BackupManager | null,
  params: unknown,
): Promise<Record<string, unknown>> {
  if (!backupManager) {
    throw new ValidationError(
      "Audit backup not enabled. Start with --audit-log <path> --audit-backup to enable.",
    );
  }

  const parsed = AuditDiffBackupSchema.parse(params);
  if (!parsed.filename) {
    throw new ValidationError("filename parameter is required");
  }

  const snapshot = await backupManager.getSnapshot(parsed.filename);
  if (!snapshot) {
    const err = new QueryError(
      `Snapshot not found: ${sanitizeLogText(parsed.filename)}`,
    );
    Object.assign(err, { code: "RESOURCE_NOT_FOUND" });
    throw err;
  }

  const { target, schema } = snapshot.metadata;
  validateIdentifier(schema);
  validateIdentifier(target);
  const { objectExists, currentDdl } = await fetchLiveTableDdl(
    adapter,
    target,
    schema,
    snapshot.ddl,
  );
  const redactedSnapshotDdl = redactDdlText(snapshot.ddl);
  const redactedCurrentDdl = redactDdlText(currentDdl);
  const { additions, removals } = computeLineDiff(
    redactedSnapshotDdl,
    redactedCurrentDdl,
  );
  const schemaDrift = additions.length > 0 || removals.length > 0;

  const shouldCheckVolume =
    objectExists &&
    (snapshot.metadata.rowCount !== undefined ||
      snapshot.metadata.totalSizeBytes !== undefined);
  const volumeDrift = shouldCheckVolume
    ? await computeVolumeDrift(
        adapter,
        schema,
        target,
        snapshot.metadata.rowCount,
        snapshot.metadata.totalSizeBytes,
      )
    : undefined;

  const compact = parsed.compact;
  const fenceNonce = createResponseFenceNonce();
  return {
    success: true,
    metadata: snapshot.metadata,
    objectExists,
    hasDrift: schemaDrift || hasVolumeChanged(volumeDrift),
    ...(schemaDrift && {
      diff: buildDiffField(additions, removals, compact, fenceNonce),
    }),
    ...(volumeDrift !== undefined && { volumeDrift }),
    ...(!compact && {
      snapshotDdl: fenceUntrustedContent(
        redactedSnapshotDdl,
        MAX_DUMP_DDL_CHARS,
        fenceNonce,
      ),
      currentDdl: fenceUntrustedContent(
        redactedCurrentDdl,
        MAX_DUMP_DDL_CHARS,
        fenceNonce,
      ),
    }),
  };
}

export function createAuditDiffBackupTool(
  adapter: PostgresAdapter,
  backupManager: BackupManager | null,
): ToolDefinition {
  return {
    name: "pg_audit_diff_backup",
    description:
      "Compare a backup snapshot's DDL against the current live schema to show drift since the snapshot was taken.",
    group: "backup",
    inputSchema: AuditDiffBackupSchemaBase,
    outputSchema: AuditDiffBackupOutputSchema,
    annotations: readOnly("Audit Diff Backup"),
    icons: getToolIcons("backup", readOnly("Audit Diff Backup")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        return await handleAuditDiffBackup(adapter, backupManager, params);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_audit_diff_backup",
        });
      }
    },
  };
}
