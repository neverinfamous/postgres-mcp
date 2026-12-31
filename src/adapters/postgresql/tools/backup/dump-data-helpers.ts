/**
 * PostgreSQL Backup Tools - Dump Data Helpers
 *
 * INSERT statement formatting and bounded `LIMIT + 1` row export for `pg_dump_table`.
 * [INVARIANT]: Intentionally omits `redactPgSqlLiterals` to preserve exported row literals;
 * enforces `redactInlineSecrets`, `stripUnsafeControlChars`, `MAX_INSERT_STATEMENTS_BYTES`,
 * and shared `fenceNonce`.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type { RequestContext } from "../../../../types/index.js";
import {
  fenceUntrustedContent,
  redactInlineSecrets,
  stripUnsafeControlChars,
} from "../../../../utils/log-sanitizer.js";
import {
  sanitizeIdentifier,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import {
  buildProgressContext,
  sendProgress,
} from "../../../../utils/progress-utils.js";

export const MAX_DUMP_DATA_LIMIT = 10_000;
export const MAX_INSERT_STATEMENTS_BYTES = 100 * 1024;

function formatInsertValue(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return "NULL";
    const pgTimestamp = value.toISOString().replace("T", " ");
    return `'${pgTimestamp}'`;
  }
  if (typeof value === "string") {
    if (
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/.test(
        value,
      )
    ) {
      const pgTimestamp = value.replace("T", " ");
      return `'${pgTimestamp.replace(/'/g, "''")}'`;
    }
    return `'${value.replace(/'/g, "''")}'`;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "NULL";
  }
  if (typeof value === "boolean") {
    return String(value);
  }
  if (typeof value === "bigint") {
    return String(value);
  }
  if (Buffer.isBuffer(value)) {
    return `'\\x${value.toString("hex")}'::bytea`;
  }
  if (ArrayBuffer.isView(value)) {
    const view = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    return `'\\x${view.toString("hex")}'::bytea`;
  }
  return `'${JSON.stringify(value).replace(/'/g, "''")}'::jsonb`;
}

function buildInsertStatements(
  rows: Record<string, unknown>[],
  tableName: string,
  schemaName: string,
  fenceNonce?: string,
  rowTruncated = false,
  effectiveLimit?: number,
): { sql: string; truncated: boolean } | undefined {
  const firstRow = rows[0];
  if (firstRow === undefined) return undefined;
  const cols = Object.keys(firstRow)
    .map((c) => sanitizeIdentifier(c))
    .join(", ");
  const qualified = sanitizeTableName(tableName, schemaName);
  const lines: string[] = [];
  let totalBytes = 0;
  let byteTruncated = false;
  for (const row of rows) {
    const vals = Object.entries(row)
      .map(([, value]) => formatInsertValue(value))
      .join(", ");
    const stmt = `INSERT INTO ${qualified} (${cols}) VALUES (${vals});`;
    const stmtBytes =
      Buffer.byteLength(stmt, "utf8") + (lines.length > 0 ? 1 : 0);
    if (totalBytes + stmtBytes > MAX_INSERT_STATEMENTS_BYTES) {
      byteTruncated = true;
      break;
    }
    lines.push(stmt);
    totalBytes += stmtBytes;
  }
  const truncated = byteTruncated || rowTruncated;
  const suffix = byteTruncated
    ? "\n-- Truncated: output exceeded 100 KB byte cap"
    : rowTruncated
      ? `\n-- Truncated: output exceeded row limit of ${String(effectiveLimit ?? rows.length)} rows`
      : "";
  return {
    sql: fenceUntrustedContent(
      stripUnsafeControlChars(
        redactInlineSecrets(lines.join("\n") + suffix),
        true,
      ),
      undefined,
      fenceNonce,
    ),
    truncated,
  };
}

export async function appendTableData(
  adapter: PostgresAdapter,
  context: RequestContext,
  schemaName: string,
  tableName: string,
  limit: number | undefined,
  fenceNonce?: string,
): Promise<{ sql: string; truncated: boolean } | undefined> {
  if (
    limit !== undefined &&
    (!Number.isSafeInteger(limit) || limit < 0 || limit > MAX_DUMP_DATA_LIMIT)
  ) {
    throw new Error(
      `Validation error: limit must be a safe integer between 0 and ${String(MAX_DUMP_DATA_LIMIT)}`,
    );
  }
  const effectiveLimit = limit === 0 ? MAX_DUMP_DATA_LIMIT : (limit ?? 500);
  // [INVARIANT]: Fetch effectiveLimit + 1 rows so row-count truncation sets `truncated: true`.
  const limitClause = ` LIMIT ${String(effectiveLimit + 1)}`;
  const progress = buildProgressContext(context);
  await sendProgress(progress, 1, 3, "Fetching table data...");

  const dataResult = await adapter.executeQuery(
    `SELECT * FROM ${sanitizeTableName(tableName, schemaName)}${limitClause}`,
  );
  let inserts: { sql: string; truncated: boolean } | undefined;
  if (dataResult.rows !== undefined && dataResult.rows.length > 0) {
    const rowTruncated = dataResult.rows.length > effectiveLimit;
    const boundedRows = rowTruncated
      ? dataResult.rows.slice(0, effectiveLimit)
      : dataResult.rows;
    await sendProgress(
      progress,
      2,
      3,
      `Processing ${String(boundedRows.length)} rows...`,
    );
    inserts = buildInsertStatements(
      boundedRows,
      tableName,
      schemaName,
      fenceNonce,
      rowTruncated,
      effectiveLimit,
    );
  }
  await sendProgress(progress, 3, 3, "Dump complete");
  return inserts;
}
