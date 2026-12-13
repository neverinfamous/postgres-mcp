/**
 * postgres-mcp — Audit Logger
 *
 * Async-buffered JSONL writer for the audit trail. Appends one
 * JSON object per line to a configurable file path, or writes to
 * stderr for containerised deployments (`--audit-log stderr`).
 *
 * Non-throwing by design: audit failures log to stderr but never
 * propagate to tool callers.
 */

import {
  appendFile,
  chmod,
  lstat,
  mkdir,
  open,
  rename,
  stat,
} from "node:fs/promises";
import { dirname } from "node:path";
import {
  asBoolean,
  asNumber,
  asNullableString,
  asOptionalString,
  asString,
  asStringArray,
  isRecord,
} from "../utils/type-guards.js";
import { runSequential } from "../utils/async-helpers.js";
import { assertSafeIoPath } from "../utils/security-utils.js";

const VALID_CATEGORIES = new Set<string>([
  "read",
  "write",
  "admin",
  "auth",
  "error",
]);

function isAuditCategory(val: string): val is AuditEntry["category"] {
  return VALID_CATEGORIES.has(val);
}

function parseAuditEntry(raw: unknown): AuditEntry | null {
  if (!isRecord(raw) || typeof raw["tool"] !== "string") return null;
  const rawCategory = asString(raw["category"], "write");
  return {
    timestamp: asString(raw["timestamp"]),
    requestId: asString(raw["requestId"]),
    tool: raw["tool"],
    caller: asOptionalString(raw["caller"]),
    category: isAuditCategory(rawCategory) ? rawCategory : "write",
    scope: asString(raw["scope"]),
    user: asNullableString(raw["user"]),
    scopes: asStringArray(raw["scopes"]),
    durationMs: asNumber(raw["durationMs"]),
    success: asBoolean(raw["success"]),
    error: asOptionalString(raw["error"]),
    args: isRecord(raw["args"]) ? raw["args"] : undefined,
    backup: asOptionalString(raw["backup"]),
    tokenEstimate:
      typeof raw["tokenEstimate"] === "number"
        ? raw["tokenEstimate"]
        : undefined,
  };
}
import type { AuditConfig, AuditEntry } from "./types.js";

/** Maximum entries to buffer before forcing a flush */
const BUFFER_HIGH_WATER = 50;

/** Hard cap on in-memory buffered entries during prolonged write failures */
const MAX_BUFFER_ENTRIES = 1_000;

/** Auto-flush interval in milliseconds */
const FLUSH_INTERVAL_MS = 100;

/** Default number of recent entries returned by `recent()` */
const DEFAULT_RECENT_COUNT = 50;

/** Special logPath value that routes audit output to stderr */
const STDERR_SENTINEL = "stderr";

/**
 * Maximum bytes to read from the end of the audit log for `recent()`.
 * 64 KB is enough for ~100+ typical JSONL audit entries (~500 bytes each).
 * Files smaller than this are read in full; larger files only read the tail.
 */
const TAIL_READ_BYTES = 65_536;

export class AuditLogger {
  readonly config: AuditConfig;

  private buffer: string[] = [];
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private activeFlush: Promise<void> | null = null;
  private closed = false;
  private dirEnsured = false;
  private readonly stderrMode: boolean;
  private readonly allowedIoRoots: readonly string[] | undefined;

  constructor(config: AuditConfig, allowedIoRoots?: readonly string[]) {
    this.config = config;
    this.stderrMode = config.logPath.toLowerCase() === STDERR_SENTINEL;
    this.allowedIoRoots = allowedIoRoots;

    if (
      config.enabled &&
      !this.stderrMode &&
      this.allowedIoRoots !== undefined
    ) {
      assertSafeIoPath(config.logPath, this.allowedIoRoots);
    }

    if (config.enabled) {
      // Use unref() so the timer doesn't keep the process alive
      this.flushTimer = setInterval(() => {
        void this.flush();
      }, FLUSH_INTERVAL_MS);
      this.flushTimer.unref();
    }
  }

  /**
   * Append an audit entry to the buffer.
   * Non-blocking — the entry is serialised and queued; the
   * actual file write happens on the next flush cycle.
   */
  log(entry: AuditEntry): void {
    if (this.closed || !this.config.enabled) return;

    this.buffer.push(JSON.stringify(entry));

    // Eagerly flush when the buffer is full
    if (this.buffer.length >= BUFFER_HIGH_WATER) {
      void this.flush();
    }
  }

  /**
   * Flush the buffer to disk.
   * Safe to call concurrently — serialises via `this.activeFlush` Promise.
   */
  async flush(): Promise<void> {
    // If a flush is currently running, wait for it to finish
    if (this.activeFlush) {
      await this.activeFlush;
      // If the buffer is empty after waiting, return
      if (this.buffer.length === 0) return;
    }

    if (this.buffer.length === 0) return;

    const doFlush = async (): Promise<void> => {
      // Rotate before writing if the log exceeds the configured size
      await this.rotateIfNeeded();

      // Swap the buffer so new entries can accumulate while we write
      const lines = this.buffer;
      this.buffer = [];

      try {
        if (this.stderrMode) {
          // Stderr mode: write directly, no buffering to disk
          process.stderr.write(lines.join("\n") + "\n");
        } else {
          await this.ensureDirectory();
          await this.assertNotSymlink(this.config.logPath);
          // One appendFile call with restrictive 0o600 permissions
          await appendFile(this.config.logPath, lines.join("\n") + "\n", {
            encoding: "utf-8",
            mode: 0o600,
          });
          await chmod(this.config.logPath, 0o600).catch(() => undefined);
        }
      } catch (err) {
        // Never throw — audit must not break tool execution
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[AUDIT] Write failed: ${message}\n`);
        // Re-queue failed lines up to MAX_BUFFER_ENTRIES to prevent OOM
        const combined = [...lines, ...this.buffer];
        this.buffer =
          combined.length > MAX_BUFFER_ENTRIES
            ? combined.slice(combined.length - MAX_BUFFER_ENTRIES)
            : combined;
      }
    };

    this.activeFlush = doFlush();
    try {
      await this.activeFlush;
    } finally {
      this.activeFlush = null;
    }
  }

  /**
   * Gracefully close the logger — flush remaining entries and stop the timer.
   */
  async close(): Promise<void> {
    this.closed = true;

    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }

    await this.flush();
  }

  /**
   * Read the most recent audit entries from the log file.
   * Uses a streaming tail-read: only the last TAIL_READ_BYTES (64 KB) are
   * read from disk, preventing O(n) memory spikes for large audit logs.
   * Used by the `postgres://audit` resource.
   *
   * @param count Maximum number of entries to return (default 50)
   */
  async recent(count: number = DEFAULT_RECENT_COUNT): Promise<AuditEntry[]> {
    // Stderr mode has no file to read from
    if (this.stderrMode) return [];

    // Force flush buffered entries to ensure the read includes up-to-the-millisecond events
    await this.flush();

    try {
      await this.assertNotSymlink(this.config.logPath);
      // Open directly — avoids TOCTOU race between stat() and open()
      let fh: Awaited<ReturnType<typeof open>>;
      try {
        fh = await open(this.config.logPath, "r");
      } catch {
        // File does not exist yet
        return [];
      }

      try {
        // stat after open — file is guaranteed to exist since we hold the FD
        const info = await stat(this.config.logPath);
        const fileSize = info.size;
        if (fileSize === 0) return [];

        // Read only the tail of the file — avoids loading entire log into memory
        const readSize = Math.min(fileSize, TAIL_READ_BYTES);
        const startOffset = fileSize - readSize;

        const buf = Buffer.alloc(readSize);
        await fh.read(buf, 0, readSize, startOffset);
        const chunk = buf.toString("utf-8");

        // Split into lines: if we started mid-file, discard the first
        // (likely partial) line
        const rawLines = chunk.split("\n").filter(Boolean);
        const lines = startOffset > 0 ? rawLines.slice(1) : rawLines;
        const tail = lines.slice(-count);

        return tail.reduce<AuditEntry[]>((acc, line) => {
          try {
            const entry = parseAuditEntry(JSON.parse(line));
            if (entry) acc.push(entry);
          } catch {
            // Gracefully ignore corrupted or partial log entries
          }
          return acc;
        }, []);
      } finally {
        await fh.close();
      }
    } catch {
      return [];
    }
  }

  private async assertNotSymlink(targetPath: string): Promise<void> {
    if (this.allowedIoRoots !== undefined && targetPath === this.config.logPath) {
      assertSafeIoPath(targetPath, this.allowedIoRoots);
    }
    const info = await lstat(targetPath).catch(() => null);
    if (info?.isSymbolicLink()) {
      throw new Error(`Refusing to access symlinked audit path: ${targetPath}`);
    }
  }

  /**
   * Ensure the parent directory of the log file exists with restrictive 0o700 permissions.
   */
  private async ensureDirectory(): Promise<void> {
    if (this.dirEnsured) return;
    const dirPath = dirname(this.config.logPath);
    await this.assertNotSymlink(dirPath);
    try {
      await mkdir(dirPath, { recursive: true, mode: 0o700 });
      await chmod(dirPath, 0o700).catch(() => undefined);
      this.dirEnsured = true;
    } catch {
      // Directory may already exist — that's fine
      this.dirEnsured = true;
    }
  }

  /**
   * Rotate the log file if it exceeds the configured size limit.
   * Keeps up to 5 rotated files (`.1` through `.5`); older data is discarded.
   * Rotation failure is non-fatal — audit must not block tool execution.
   */
  private async rotateIfNeeded(): Promise<void> {
    if (this.stderrMode || !this.config.maxSizeBytes) return;
    try {
      const info = await stat(this.config.logPath).catch(() => null);
      if (!info || info.size < this.config.maxSizeBytes) return;

      // Cascade rename from .4 to .5, .3 to .4, etc. to keep 5 backups (order matters!)
      await runSequential([4, 3, 2, 1], async (i) => {
        const oldFile = `${this.config.logPath}.${String(i)}`;
        const newFile = `${this.config.logPath}.${String(i + 1)}`;
        await rename(oldFile, newFile).catch(() => null);
      });

      // Rename current to .1
      const rotatedPath = `${this.config.logPath}.1`;
      await rename(this.config.logPath, rotatedPath);
    } catch {
      // Rotation failure must not block logging
    }
  }
}
