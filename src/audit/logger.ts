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

import { constants as fsConstants, type Stats } from "node:fs";
import { lstat, mkdir, open, rename } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { isEnoentError, safeChmod } from "./backup-io.js";
import { parseAuditEntry, serializeAuditLine } from "./logger-codec.js";
import {
  readRecentAuditJsonl,
  readRecentAuditJsonlWithMeta,
} from "./logger-tail.js";
import { runSequential } from "../utils/async-helpers.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import { logger } from "../utils/logger.js";
import { assertSafeIoPath } from "../utils/security-utils.js";
import type {
  AuditSearchFilters,
  SystemDb,
} from "../observability/system-db.js";
import type { AuditConfig, AuditEntry } from "./types.js";

/**
 * [INVARIANT]: `open(..., O_CREAT, 0o600)` only applies mode on newly created
 * files. Calling `fh.chmod(0o600)` on the open descriptor tightens pre-existing
 * POSIX audit logs without a path-based `chmod()` symlink/TOCTOU race (skips `win32`).
 */
async function ensurePrivateFileMode(
  fh: Awaited<ReturnType<typeof open>>,
  mode: number,
): Promise<void> {
  if (process.platform === "win32" || (mode & 0o777) === 0o600) return;
  try {
    await fh.chmod(0o600);
  } catch {
    // Non-fatal: best-effort permission tightening on pre-existing files
  }
}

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
  private bufferHead = 0;
  private sqliteQueue: AuditEntry[] = [];
  private sqliteQueueHead = 0;
  private sqliteEnabled = true;
  private systemDb: SystemDb | null = null;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private activeFlush: Promise<void> | null = null;
  private lastFlushFailed = false;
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
        this.lastFlushFailed = false;
        void this.flush();
      }, FLUSH_INTERVAL_MS);
      this.flushTimer.unref();
    }
  }

  setSystemDb(systemDb: SystemDb): void {
    this.systemDb = systemDb;
    this.sqliteEnabled = true;
    if (this.sqliteQueue.length - this.sqliteQueueHead > 0 && systemDb.isReady()) {
      this.flushSqliteQueue();
    }
  }

  /** Disable SQLite buffering when SystemDb is unavailable or unused. */
  disableSqliteQueue(): void {
    this.sqliteEnabled = false;
    this.sqliteQueue = [];
    this.sqliteQueueHead = 0;
  }

  private flushSqliteQueue(): void {
    const queued = this.sqliteQueue.length - this.sqliteQueueHead;
    if (!this.systemDb?.isReady() || queued === 0) return;
    const pending =
      this.sqliteQueueHead > 0
        ? this.sqliteQueue.slice(this.sqliteQueueHead)
        : this.sqliteQueue;
    this.sqliteQueue = [];
    this.sqliteQueueHead = 0;
    try {
      this.systemDb.insertAuditBatch(pending);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[AUDIT] SystemDb write failed: ${sanitizeLogText(msg)}\n`);
      const combined = [...pending, ...this.sqliteQueue];
      this.sqliteQueue =
        combined.length > MAX_BUFFER_ENTRIES
          ? combined.slice(combined.length - MAX_BUFFER_ENTRIES)
          : combined;
      this.sqliteQueueHead = 0;
    }
  }

  /**
   * Append an audit entry to the buffer.
   * Non-blocking — the entry is serialised and queued; the
   * actual file write happens on the next flush cycle.
   */
  log(entry: AuditEntry): void {
    if (this.closed || !this.config.enabled) return;

    this.lastFlushFailed = false;
    this.buffer.push(serializeAuditLine(entry));
    if (this.buffer.length - this.bufferHead > MAX_BUFFER_ENTRIES) {
      this.bufferHead++;
      if (this.bufferHead >= MAX_BUFFER_ENTRIES) {
        this.buffer = this.buffer.slice(this.bufferHead);
        this.bufferHead = 0;
      }
    }
    if (this.sqliteEnabled && !this.stderrMode) {
      this.sqliteQueue.push(entry);
      if (this.sqliteQueue.length - this.sqliteQueueHead > MAX_BUFFER_ENTRIES) {
        this.sqliteQueueHead++;
        if (this.sqliteQueueHead >= MAX_BUFFER_ENTRIES) {
          this.sqliteQueue = this.sqliteQueue.slice(this.sqliteQueueHead);
          this.sqliteQueueHead = 0;
        }
      }
    }

    if (this.buffer.length - this.bufferHead >= BUFFER_HIGH_WATER && this.activeFlush === null) {
      void this.flush();
    }
  }

  private async writeLinesToFile(
    lines: readonly string[],
    rotation: { checked: boolean; stat: Stats | null },
  ): Promise<void> {
    await this.ensureDirectory();
    const hasNoFollow = (fsConstants.O_NOFOLLOW ?? 0) !== 0;
    const preStat = !hasNoFollow
      ? rotation.checked && rotation.stat !== null
        ? rotation.stat
        : await this.assertNotSymlink(this.config.logPath)
      : null;
    if (!rotation.checked && hasNoFollow && this.allowedIoRoots !== undefined) {
      assertSafeIoPath(this.config.logPath, this.allowedIoRoots);
    }
    const fh = await open(
      this.config.logPath,
      fsConstants.O_APPEND |
        fsConstants.O_CREAT |
        fsConstants.O_WRONLY |
        (fsConstants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      const fileStat = await fh.stat();
      if (!fileStat.isFile()) {
        throw new Error("Refusing to write to non-regular audit log file");
      }
      if (
        preStat !== null &&
        preStat.ino !== 0 &&
        (fileStat.dev !== preStat.dev || fileStat.ino !== preStat.ino)
      ) {
        throw new Error(
          "Refusing to write to audit log file replaced between lstat and open",
        );
      }
      await ensurePrivateFileMode(fh, fileStat.mode);
      await fh.writeFile(lines.join("\n") + "\n", { encoding: "utf-8" });
    } finally {
      await fh.close();
    }
  }

  /**
   * Flush the buffer to disk.
   * Safe to call concurrently — serialises via `this.activeFlush` Promise.
   */
  async flush(): Promise<void> {
    // If a flush is currently running, wait for it to finish and re-check
    // so multiple concurrent waiters serialize rather than racing doFlush().
    // When the awaited attempt failed, return immediately to avoid retry storms.
    if (this.activeFlush) {
      await this.activeFlush;
      if (this.lastFlushFailed) return;
      return this.flush();
    }

    if (this.buffer.length - this.bufferHead === 0) {
      this.flushSqliteQueue();
      return;
    }

    const doFlush = async (): Promise<void> => {
      this.lastFlushFailed = false;
      const rotation = await this.rotateIfNeeded();

      // Swap the buffer so new entries can accumulate while we write
      const lines =
        this.bufferHead > 0 ? this.buffer.slice(this.bufferHead) : this.buffer;
      this.buffer = [];
      this.bufferHead = 0;

      try {
        if (this.stderrMode) {
          process.stderr.write(lines.join("\n") + "\n");
        } else {
          await this.writeLinesToFile(lines, rotation);
          this.flushSqliteQueue();
        }
      } catch (err) {
        this.lastFlushFailed = true;
        // Never throw — audit must not break tool execution
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[AUDIT] Write failed: ${sanitizeLogText(message)}\n`);
        // Re-queue failed lines up to MAX_BUFFER_ENTRIES to prevent OOM
        const pendingBuffer =
          this.bufferHead > 0 ? this.buffer.slice(this.bufferHead) : this.buffer;
        const combined = [...lines, ...pendingBuffer];
        this.buffer =
          combined.length > MAX_BUFFER_ENTRIES
            ? combined.slice(combined.length - MAX_BUFFER_ENTRIES)
            : combined;
        this.bufferHead = 0;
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
   * Read the most recent audit entries.
   * Queries `SystemDb` first when ready, falling back to a single 64 KiB JSONL
   * tail read. Used by the `postgres://audit` resource.
   *
   * @param count Maximum number of entries to return (default 50)
   */
  async recent(count: number = DEFAULT_RECENT_COUNT): Promise<AuditEntry[]> {
    if (this.stderrMode || !Number.isFinite(count) || Math.trunc(count) <= 0) {
      return [];
    }

    // Force flush buffered entries to ensure the read includes up-to-the-millisecond events
    await this.flush();

    if (this.systemDb?.isReady()) {
      try {
        return this.systemDb.queryRecentAuditLogs(count).reverse();
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(
          `[postgres-mcp] audit recent SQLite fallback failed: ${sanitizeLogText(msg)}\n`,
        );
      }
    }

    return readRecentAuditJsonl({
      logPath: this.config.logPath,
      count,
      tailReadBytes: TAIL_READ_BYTES,
      allowedIoRoots: this.allowedIoRoots,
      assertNotSymlink: (p) => this.assertNotSymlink(p),
      parseAuditEntry,
    });
  }

  private async assertNotSymlink(targetPath: string, allowDirectory = false): Promise<Stats | null> {
    if (this.allowedIoRoots !== undefined) {
      assertSafeIoPath(targetPath, this.allowedIoRoots, { allowDirectory });
    }
    const info = await lstat(targetPath).catch((err: unknown) => {
      if (isEnoentError(err)) return null;
      throw err;
    });
    if (info?.isSymbolicLink()) {
      throw new Error(`Refusing to access symlinked audit path: ${targetPath}`);
    }
    return info;
  }

  /**
   * Ensure the parent directory of the log file exists with restrictive 0o700 permissions.
   */
  private async ensureDirectory(): Promise<void> {
    if (this.dirEnsured) return;
    const dirPath = dirname(resolve(this.config.logPath));
    await this.assertNotSymlink(dirPath, true);
    try {
      await mkdir(dirPath, { recursive: true, mode: 0o700 });
      await safeChmod(dirPath, 0o700);
      this.dirEnsured = true;
    } catch (error: unknown) {
      this.dirEnsured = false;
      logger.warn("Failed to create audit log directory", {
        error: sanitizeLogText(
          error instanceof Error ? error.message : String(error),
        ),
      });
      throw error;
    }
  }

  /**
   * Rotate the log file if it exceeds the configured size limit.
   * Keeps up to 5 rotated files (`.1` through `.5`); older data is discarded.
   * Rotation failure is non-fatal — audit must not block tool execution.
   */
  private async rotateIfNeeded(): Promise<{
    checked: boolean;
    stat: Stats | null;
  }> {
    if (this.stderrMode || !Number.isFinite(this.config.maxSizeBytes) || this.config.maxSizeBytes <= 0) {
      return { checked: false, stat: null };
    }
    try {
      const info = await this.assertNotSymlink(this.config.logPath);
      if (
        !info ||
        info.isSymbolicLink() ||
        info.size < this.config.maxSizeBytes
      ) {
        return { checked: true, stat: info };
      }

      // Cascade rename from .4 to .5, .3 to .4, etc. to keep 5 backups (order matters!)
      await runSequential([4, 3, 2, 1], async (i) => {
        const oldFile = `${this.config.logPath}.${String(i)}`;
        const newFile = `${this.config.logPath}.${String(i + 1)}`;
        await this.assertNotSymlink(oldFile);
        await this.assertNotSymlink(newFile);
        try {
          await rename(oldFile, newFile);
        } catch (err: unknown) {
          if (!isEnoentError(err)) throw err;
        }
      });

      const rotatedPath = `${this.config.logPath}.1`;
      await rename(this.config.logPath, rotatedPath);
      return { checked: true, stat: null };
    } catch (err: unknown) {
      // Rotation failure must not block logging
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `[postgres-mcp] audit log rotation failed: ${sanitizeLogText(msg)}\n`,
      );
      return { checked: false, stat: null };
    }
  }

  /**
   * Search and paginate audit trail entries.
   * Queries `SystemDb` SQLite sidecar when ready; falls back to filtering recent JSONL entries.
   */
  async search(filters: AuditSearchFilters): Promise<{
    entries: AuditEntry[];
    totalCount: number;
    source: "sqlite" | "jsonl";
    truncated?: boolean;
  }> {
    if (this.stderrMode) {
      return { entries: [], totalCount: 0, source: "jsonl" };
    }
    await this.flush();
    if (this.systemDb?.isReady()) {
      try {
        return { ...this.systemDb.searchAuditLogs(filters), source: "sqlite" };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[postgres-mcp] audit search SQLite fallback failed: ${sanitizeLogText(msg)}\n`);
      }
    }

    const tailRes = await readRecentAuditJsonlWithMeta({
      logPath: this.config.logPath,
      count: 1000,
      tailReadBytes: TAIL_READ_BYTES,
      allowedIoRoots: this.allowedIoRoots,
      assertNotSymlink: (p) => this.assertNotSymlink(p),
      parseAuditEntry,
    });
    const recentEntries = [...tailRes.entries].reverse();
    const tailTruncated = tailRes.tailTruncated;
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
    const truncated = tailTruncated || recentEntries.length >= 1000;
    return {
      entries: matched.slice(offset, offset + limit),
      totalCount: matched.length,
      source: "jsonl",
      truncated,
    };
  }
}
