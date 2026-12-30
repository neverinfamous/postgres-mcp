/**
 * postgres-mcp — Audit Logger JSONL Tail Reader
 *
 * [BOUNDARY]: Reads trailing bytes of the JSONL audit log safely via O_NOFOLLOW + fstat
 * without loading the full file into memory. Non-ENOENT errors log sanitized
 * diagnostics to stderr rather than failing silently.
 */

import { type BigIntStats, constants as fsConstants } from "node:fs";
import { open, rename } from "node:fs/promises";
import { runSequential } from "../utils/async-helpers.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import { assertSafeIoPath } from "../utils/security-utils.js";
import { exceedsJsonBracketDepth } from "../utils/type-guards.js";
import { isEnoentError } from "./backup-io.js";
import type { AuditSearchFilters } from "../observability/system-db.js";
import type { AuditEntry } from "./types.js";

function warnAuditTailError(context: string, error: unknown): void {
  const msg = error instanceof Error ? error.message : String(error);
  process.stderr.write(
    `[postgres-mcp] audit-tail ${context}: ${sanitizeLogText(msg)}\n`,
  );
}

export interface AuditTailReadResult {
  entries: AuditEntry[];
  tailTruncated: boolean;
}

function parseTailLines(
  chunk: string,
  count: number,
  startOffset: number,
  parseAuditEntry: (raw: unknown) => AuditEntry | null,
): AuditEntry[] {
  // If we started mid-file, discard the first (likely partial) line
  const rawLines = chunk.split("\n");
  const lines = startOffset > 0 ? rawLines.slice(1) : rawLines;
  const entries: AuditEntry[] = [];
  for (let i = lines.length - 1; i >= 0 && entries.length < count; i--) {
    const line = lines[i];
    if (line === undefined || line.trim() === "") continue;
    if (exceedsJsonBracketDepth(line, 64)) continue;
    try {
      const entry = parseAuditEntry(JSON.parse(line));
      if (entry) entries.push(entry);
    } catch {
      // Gracefully ignore corrupted or partial log entries
    }
  }
  entries.reverse();
  return entries;
}

async function readExactTail(
  fh: Awaited<ReturnType<typeof open>>,
  buf: Buffer,
  readSize: number,
  startOffset: number,
  totalRead = 0,
): Promise<number> {
  if (totalRead >= readSize) return totalRead;
  const { bytesRead } = await fh.read(
    buf,
    totalRead,
    readSize - totalRead,
    startOffset + totalRead,
  );
  if (bytesRead === 0) return totalRead;
  return readExactTail(fh, buf, readSize, startOffset, totalRead + bytesRead);
}

export async function readRecentAuditJsonlWithMeta(opts: {
  logPath: string;
  count: number;
  tailReadBytes: number;
  allowedIoRoots: readonly string[] | undefined;
  assertNotSymlink: (targetPath: string) => Promise<BigIntStats | null>;
  parseAuditEntry: (raw: unknown) => AuditEntry | null;
}): Promise<AuditTailReadResult> {
  const count = Math.trunc(opts.count);
  if (!Number.isFinite(count) || count <= 0) {
    return { entries: [], tailTruncated: false };
  }
  try {
    if (opts.allowedIoRoots !== undefined) {
      assertSafeIoPath(opts.logPath, opts.allowedIoRoots);
    }
    const noFollowFlag = fsConstants.O_NOFOLLOW ?? 0;
    const preStat =
      noFollowFlag === 0 ? await opts.assertNotSymlink(opts.logPath) : null;
    // POSIX opens with O_NOFOLLOW; Windows (O_NOFOLLOW === 0) guards with lstat + fstat dev/ino match.
    let fh: Awaited<ReturnType<typeof open>>;
    try {
      fh = await open(opts.logPath, fsConstants.O_RDONLY | noFollowFlag);
    } catch (error: unknown) {
      if (!isEnoentError(error)) {
        warnAuditTailError("open failed", error);
      }
      return { entries: [], tailTruncated: false };
    }

    try {
      // fstat on open descriptor — avoids path-based TOCTOU race
      const info = await fh.stat({ bigint: true });
      if (!info.isFile()) {
        warnAuditTailError(
          "non-regular file rejected",
          new Error("Audit log path is not a regular file"),
        );
        return { entries: [], tailTruncated: false };
      }
      if (
        preStat !== null &&
        preStat.ino !== 0n &&
        (info.dev !== preStat.dev || info.ino !== preStat.ino)
      ) {
        warnAuditTailError(
          "path changed during open",
          new Error("Audit log device/inode mismatch"),
        );
        return { entries: [], tailTruncated: false };
      }
      const size = Number(info.size);
      if (size === 0) return { entries: [], tailTruncated: false };

      // Read only the tail of the file — avoids loading entire log into memory
      const readSize = Math.min(size, opts.tailReadBytes);
      const startOffset = size - readSize;
      const buf = Buffer.alloc(readSize);
      const totalRead = await readExactTail(fh, buf, readSize, startOffset);
      const chunk = buf.subarray(0, totalRead).toString("utf-8");
      const entries = parseTailLines(
        chunk,
        count,
        startOffset,
        opts.parseAuditEntry,
      );
      return { entries, tailTruncated: startOffset > 0 };
    } finally {
      await fh.close();
    }
  } catch (error: unknown) {
    if (!isEnoentError(error)) {
      warnAuditTailError("read failed", error);
    }
    return { entries: [], tailTruncated: false };
  }
}

export async function readRecentAuditJsonl(
  opts: Parameters<typeof readRecentAuditJsonlWithMeta>[0],
): Promise<AuditEntry[]> {
  return (await readRecentAuditJsonlWithMeta(opts)).entries;
}

export function filterAndPaginateAuditEntries(
  entries: AuditEntry[],
  tailTruncated: boolean,
  filters: AuditSearchFilters,
): {
  entries: AuditEntry[];
  totalCount: number;
  source: "jsonl";
  truncated: boolean;
} {
  const recentEntries = [...entries].reverse();
  const needle = filters.search?.toLowerCase();
  const matched = recentEntries.filter((e) => {
    if (filters.tool && e.tool !== filters.tool) return false;
    if (filters.category && e.category !== filters.category) return false;
    if (filters.success !== undefined && e.success !== filters.success) {
      return false;
    }
    if (filters.requestId && e.requestId !== filters.requestId) return false;
    if (filters.fromTimestamp && e.timestamp < filters.fromTimestamp) {
      return false;
    }
    if (filters.toTimestamp && e.timestamp > filters.toTimestamp) return false;
    if (needle) {
      const hay = `${e.tool} ${e.error ?? ""} ${e.args ? JSON.stringify(e.args) : ""}`.toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });
  const rawLimit =
    typeof filters.limit === "number" && Number.isFinite(filters.limit)
      ? filters.limit
      : 50;
  const rawOffset =
    typeof filters.offset === "number" && Number.isFinite(filters.offset)
      ? filters.offset
      : 0;
  const limit = Math.min(Math.max(1, Math.trunc(rawLimit)), 1000);
  const offset = Math.max(0, Math.trunc(rawOffset));
  return {
    entries: matched.slice(offset, offset + limit),
    totalCount: matched.length,
    source: "jsonl",
    truncated: tailTruncated || recentEntries.length >= 1000,
  };
}

/**
 * Rotate the audit JSONL log file if it reaches or exceeds `Math.floor(maxSizeBytes)`, keeping `.1`–`.5`.
 * Non-fatal: rotation failures log to stderr without blocking tool execution.
 */
export async function rotateAuditLogFiles(opts: {
  logPath: string;
  maxSizeBytes: number;
  assertNotSymlink: (targetPath: string) => Promise<BigIntStats | null>;
}): Promise<{ checked: boolean; stat: BigIntStats | null }> {
  if (!Number.isFinite(opts.maxSizeBytes) || opts.maxSizeBytes <= 0) {
    return { checked: false, stat: null };
  }
  try {
    const info = await opts.assertNotSymlink(opts.logPath);
    if (!info || info.isSymbolicLink() || info.size < BigInt(Math.floor(opts.maxSizeBytes))) {
      return { checked: true, stat: info };
    }

    // Cascade rename from .4 to .5, .3 to .4, etc. to keep 5 backups (order matters!)
    await runSequential([4, 3, 2, 1], async (i) => {
      const oldFile = `${opts.logPath}.${String(i)}`;
      const newFile = `${opts.logPath}.${String(i + 1)}`;
      await opts.assertNotSymlink(oldFile);
      await opts.assertNotSymlink(newFile);
      try {
        await rename(oldFile, newFile);
      } catch (err: unknown) {
        if (!isEnoentError(err)) throw err;
      }
    });

    await rename(opts.logPath, `${opts.logPath}.1`);
    return { checked: true, stat: null };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `[postgres-mcp] audit log rotation failed: ${sanitizeLogText(msg)}\n`,
    );
    return { checked: false, stat: null };
  }
}
