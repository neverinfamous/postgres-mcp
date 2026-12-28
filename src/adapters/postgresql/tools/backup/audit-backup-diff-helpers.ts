/**
 * PostgreSQL Audit Backup Diff - Pure Formatting & Diff Helpers
 *
 * [BOUNDARY]: Leaf helper module for `audit-backup-diff.ts` containing pure
 * DDL sequence/PK formatting, line diffing, volume summaries, and output caps.
 */

import { MAX_DUMP_DDL_CHARS } from "./dump-helpers.js";

export interface VolumeDrift {
  rowCountSnapshot?: number;
  rowCountCurrent?: number;
  sizeBytesSnapshot?: number;
  sizeBytesCurrent?: number;
  summary: string;
}

function splitSqlColumnList(listText: string): string[] {
  const parts: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < listText.length; i++) {
    const ch = listText.charAt(i);
    if (ch === '"') {
      current += ch;
      if (inQuotes && listText[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (ch === "," && !inQuotes) {
      if (current.trim() !== "") parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim() !== "") parts.push(current.trim());
  return parts;
}

function extractUsingBtreeColumnList(pkSql: string): string | undefined {
  const markerMatch = /USING\s+btree\s*\(/i.exec(pkSql);
  if (!markerMatch) return undefined;
  const openIdx = markerMatch.index + markerMatch[0].length - 1;
  let inQuotes = false;
  for (let i = openIdx + 1; i < pkSql.length; i++) {
    const ch = pkSql.charAt(i);
    if (ch === '"') {
      if (inQuotes && pkSql[i + 1] === '"') {
        i++;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (ch === ")" && !inQuotes) {
      return pkSql.slice(openIdx + 1, i);
    }
  }
  return undefined;
}

export function formatPrimaryKeyLine(pkSql: string): string | undefined {
  const pkCols = extractUsingBtreeColumnList(pkSql);
  if (pkCols === undefined) {
    return undefined;
  }
  // pg_get_indexdef might not quote column names, whereas buildTableDdl snapshot DDL always quotes them.
  // Quote them here to match the snapshot DDL and avoid false positive drift.
  const quotedCols = splitSqlColumnList(pkCols)
    .map((trimmed) => (trimmed.startsWith('"') ? trimmed : `"${trimmed}"`))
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

export function prependSequenceIfNeeded(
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
  const qFallbackSchema = `"${schema.replace(/"/g, '""')}"`;
  const qFallbackName = `"${`${target}_id_seq`.replace(/"/g, '""')}"`;
  return `CREATE SEQUENCE IF NOT EXISTS ${qFallbackSchema}.${qFallbackName};\n${currentDdl}`;
}

export function computeLineDiff(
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

export function buildVolumeSummary(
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

export function hasVolumeChanged(drift: VolumeDrift | undefined): boolean {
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
export function capDiffLines(lines: string[], compact: boolean): string[] {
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
