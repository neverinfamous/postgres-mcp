/**
 * postgres-mcp — Audit Logger JSONL Tail Reader
 *
 * Reads the trailing bytes of the JSONL audit log safely via O_NOFOLLOW + fstat
 * without loading the full file into memory. Non-ENOENT errors log sanitized
 * diagnostics to stderr rather than failing silently.
 */

import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import { assertSafeIoPath } from "../utils/security-utils.js";
import type { AuditEntry } from "./types.js";

function isEnoentError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function warnAuditTailError(context: string, error: unknown): void {
  const msg = error instanceof Error ? error.message : String(error);
  process.stderr.write(
    `[postgres-mcp] audit-tail ${context}: ${sanitizeLogText(msg)}\n`,
  );
}

export async function readRecentAuditJsonl(opts: {
  logPath: string;
  count: number;
  tailReadBytes: number;
  allowedIoRoots: readonly string[] | undefined;
  assertNotSymlink: (targetPath: string) => Promise<unknown>;
  parseAuditEntry: (raw: unknown) => AuditEntry | null;
}): Promise<AuditEntry[]> {
  if (!Number.isFinite(opts.count) || opts.count <= 0) {
    return [];
  }
  try {
    if (opts.allowedIoRoots !== undefined) {
      assertSafeIoPath(opts.logPath, opts.allowedIoRoots);
    }
    const noFollowFlag = fsConstants.O_NOFOLLOW ?? 0;
    if (noFollowFlag === 0) {
      await opts.assertNotSymlink(opts.logPath);
    }
    // Open directly — avoids TOCTOU race between stat() and open()
    let fh: Awaited<ReturnType<typeof open>>;
    try {
      fh = await open(opts.logPath, fsConstants.O_RDONLY | noFollowFlag);
    } catch (error: unknown) {
      if (!isEnoentError(error)) {
        warnAuditTailError("open failed", error);
      }
      return [];
    }

    try {
      // fstat on open descriptor — avoids path-based TOCTOU race
      const info = await fh.stat();
      const fileSize = info.size;
      if (fileSize === 0) return [];

      // Read only the tail of the file — avoids loading entire log into memory
      const readSize = Math.min(fileSize, opts.tailReadBytes);
      const startOffset = fileSize - readSize;

      const buf = Buffer.alloc(readSize);
      const { bytesRead } = await fh.read(buf, 0, readSize, startOffset);
      const chunk = buf.subarray(0, bytesRead).toString("utf-8");

      // Split into lines: if we started mid-file, discard the first
      // (likely partial) line
      const rawLines = chunk.split("\n").filter(Boolean);
      const lines = startOffset > 0 ? rawLines.slice(1) : rawLines;
      const tail = lines.slice(-opts.count);

      return tail.reduce<AuditEntry[]>((acc, line) => {
        try {
          const entry = opts.parseAuditEntry(JSON.parse(line));
          if (entry) acc.push(entry);
        } catch {
          // Gracefully ignore corrupted or partial log entries
        }
        return acc;
      }, []);
    } finally {
      await fh.close();
    }
  } catch (error: unknown) {
    if (!isEnoentError(error)) {
      warnAuditTailError("read failed", error);
    }
    return [];
  }
}
