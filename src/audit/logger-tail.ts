/**
 * postgres-mcp — Audit Logger JSONL Tail Reader
 *
 * Reads the trailing bytes of the JSONL audit log safely via O_NOFOLLOW + fstat
 * without loading the full file into memory. Non-ENOENT errors log sanitized
 * diagnostics to stderr rather than failing silently.
 */

import { constants as fsConstants, type Stats } from "node:fs";
import { open } from "node:fs/promises";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import { assertSafeIoPath } from "../utils/security-utils.js";
import { isEnoentError } from "./backup-io.js";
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
  assertNotSymlink: (targetPath: string) => Promise<Stats | null>;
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
    // Open directly — avoids TOCTOU race between stat() and open()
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
      const info = await fh.stat();
      if (!info.isFile()) return { entries: [], tailTruncated: false };
      if (
        preStat !== null &&
        preStat.ino !== 0 &&
        (info.dev !== preStat.dev || info.ino !== preStat.ino)
      ) {
        return { entries: [], tailTruncated: false };
      }
      if (info.size === 0) return { entries: [], tailTruncated: false };

      // Read only the tail of the file — avoids loading entire log into memory
      const readSize = Math.min(info.size, opts.tailReadBytes);
      const startOffset = info.size - readSize;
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
