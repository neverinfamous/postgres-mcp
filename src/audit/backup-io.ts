/**
 * postgres-mcp — Snapshot Filesystem I/O Helpers
 *
 * Symlink-free, `ALLOWED_IO_ROOTS`-bounded snapshot storage I/O.
 */

import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { gunzip as gunzipCb, gzip as gzipCb, type ZlibOptions } from "node:zlib";
import { promisify } from "node:util";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import { assertSafeIoPath } from "../utils/security-utils.js";
import { exceedsJsonBracketDepth } from "../utils/type-guards.js";
import {
  DEFAULT_MAX_DATA_SIZE_BYTES,
  parseSnapshotContent,
} from "./backup-capture.js";
import {
  assertSafeSnapshotFilename,
  getSnapshotMetaPath,
  chmodDirNoFollow,
  isEnoentError,
  logSnapshotIoWarning,
  readBoundedNoFollowFile,
  readSnapshotMetadataSidecar,
  SNAPSHOT_META_EXT,
  writeSnapshotMetadataSidecar,
} from "./backup-sidecar.js";
import type { SnapshotContent } from "./types.js";

export {
  assertSafeSnapshotFilename,
  getSnapshotMetaPath,
  chmodDirNoFollow,
  isEnoentError,
  readSnapshotMetadataSidecar,
  SNAPSHOT_META_EXT,
};

const gzipAsync = promisify(gzipCb);
const gunzipAsync = promisify<Buffer, ZlibOptions, Buffer>(gunzipCb);

export const MAX_SNAPSHOT_DECOMPRESS_BYTES =
  DEFAULT_MAX_DATA_SIZE_BYTES + 2 * 1024 * 1024;
export const SNAPSHOT_EXT = ".snapshot.json.gz";
export const SNAPSHOT_EXT_LEGACY = ".snapshot.json";

export function isSnapshotFilename(filename: string): boolean {
  return (
    filename.endsWith(SNAPSHOT_EXT) || filename.endsWith(SNAPSHOT_EXT_LEGACY)
  );
}

export async function ensureSnapshotDirectory(
  snapshotDir: string,
  allowedIoRoots: readonly string[] | undefined,
): Promise<void> {
  if (allowedIoRoots !== undefined) {
    assertSafeIoPath(snapshotDir, allowedIoRoots, { allowDirectory: true });
  }
  const existing = await lstat(snapshotDir).catch((err: unknown) => {
    if (isEnoentError(err)) return null;
    throw err;
  });
  if (existing?.isSymbolicLink()) {
    throw new Error(
      `Refusing to use symlinked snapshot directory: ${snapshotDir}`,
    );
  }
  await mkdir(snapshotDir, { recursive: true, mode: 0o700 });
  await chmodDirNoFollow(snapshotDir, 0o700);
}

export async function readDecompressedSnapshotFile(
  snapshotDir: string,
  filename: string,
  allowedIoRoots: readonly string[] | undefined,
): Promise<SnapshotContent | null> {
  assertSafeSnapshotFilename(filename);
  const filePath = join(snapshotDir, filename);
  if (allowedIoRoots !== undefined) {
    assertSafeIoPath(filePath, allowedIoRoots);
  }
  const raw = await readBoundedNoFollowFile(
    filePath,
    MAX_SNAPSHOT_DECOMPRESS_BYTES,
    false,
  );
  if (raw === null) return null;
  const decompressed =
    raw[0] === 0x1f && raw[1] === 0x8b
      ? await gunzipAsync(raw, {
          maxOutputLength: MAX_SNAPSHOT_DECOMPRESS_BYTES,
        })
      : raw;
  const jsonText = decompressed.toString("utf-8");
  if (exceedsJsonBracketDepth(jsonText, 64)) return null;
  return parseSnapshotContent(JSON.parse(jsonText));
}

function serializeSnapshotBuffer(content: SnapshotContent): Buffer {
  content.metadata.sizeBytes = 0;
  const initialJson = JSON.stringify(content, null, 2);
  const sizeBytes = Buffer.byteLength(initialJson, "utf-8");
  const sizeStr = String(sizeBytes);
  const needle = '"sizeBytes": 0';
  const idx = initialJson.indexOf(needle);
  if (idx !== -1) {
    content.metadata.sizeBytes = sizeBytes;
    const finalJson = `${initialJson.slice(0, idx)}"sizeBytes": ${sizeStr}${initialJson.slice(idx + needle.length)}`;
    return Buffer.from(finalJson, "utf-8");
  }
  content.metadata.sizeBytes = sizeBytes;
  return Buffer.from(JSON.stringify(content, null, 2), "utf-8");
}

function serializeBoundedSnapshotBuffer(
  content: SnapshotContent,
  filePath: string,
): Buffer {
  const initialBuf = serializeSnapshotBuffer(content);
  if (initialBuf.length > MAX_SNAPSHOT_DECOMPRESS_BYTES && content.data !== undefined) {
    logSnapshotIoWarning(
      "truncate oversized snapshot data",
      filePath,
      new Error(
        `Serialized snapshot (${String(initialBuf.length)} bytes) exceeded MAX_SNAPSHOT_DECOMPRESS_BYTES; omitting table data`,
      ),
    );
    delete content.data;
    delete content.metadata.rowCount;
    content.metadata.type = "ddl";
    content.metadata.dataSkipped = true;
    content.metadata.dataSkippedReason =
      "Serialized snapshot exceeded maximum size limit";
    const truncatedBuf = serializeSnapshotBuffer(content);
    if (truncatedBuf.length > MAX_SNAPSHOT_DECOMPRESS_BYTES) {
      logSnapshotIoWarning(
        "oversized DDL-only snapshot",
        filePath,
        new Error(
          `DDL-only snapshot (${String(truncatedBuf.length)} bytes) still exceeds MAX_SNAPSHOT_DECOMPRESS_BYTES`,
        ),
      );
    }
    return truncatedBuf;
  }
  return initialBuf;
}

/**
 * [SIDE-EFFECT]: Mutates `content.metadata` in place (and drops `content.data` if
 * oversized) so metadata sidecar matches the compressed payload, awaits `gzipAsync()`,
 * then queues a fire-and-forget disk write and returns once the promise is registered
 * in `pendingWrites`. Async write failures are logged to stderr; callers that return
 * `filename` before awaiting `pendingWrites` must tolerate `getSnapshot(filename)` returning `null`.
 */
export async function queueCompressedSnapshotWrite(
  snapshotDir: string,
  filename: string,
  content: SnapshotContent,
  pendingWrites: Set<Promise<void>>,
  allowedIoRoots: readonly string[] | undefined,
  onWriteSuccess?: () => Promise<void>,
): Promise<void> {
  assertSafeSnapshotFilename(filename);
  const filePath = join(snapshotDir, filename);
  if (allowedIoRoots !== undefined) {
    assertSafeIoPath(filePath, allowedIoRoots);
  }
  const payload = serializeBoundedSnapshotBuffer(content, filePath);

  const compressed = await gzipAsync(payload);
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  const writeFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW ?? 0);
  const writePromise = (async () => {
    let createdTmp = false;
    try {
      const fh = await open(tmpPath, writeFlags, 0o600);
      createdTmp = true;
      try {
        await fh.writeFile(compressed);
        if (process.platform !== "win32") {
          await fh.chmod(0o600);
        }
      } finally {
        await fh.close();
      }
      await rename(tmpPath, filePath);
      createdTmp = false;
      await writeSnapshotMetadataSidecar(
        filePath,
        content.metadata,
        allowedIoRoots,
      );
      if (onWriteSuccess) {
        await onWriteSuccess();
      }
    } catch (err: unknown) {
      if (createdTmp) {
        await unlink(tmpPath).catch((cleanupErr: unknown) => {
          logSnapshotIoWarning("remove temp snapshot", tmpPath, cleanupErr);
        });
      }
      throw err;
    }
  })().catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `[AUDIT-BACKUP] Async write failed for ${sanitizeLogText(filename)}: ${sanitizeLogText(msg)}\n`,
    );
  });

  pendingWrites.add(writePromise);
  void writePromise.finally(() => {
    pendingWrites.delete(writePromise);
  });
}

const SNAPSHOT_IO_CONCURRENCY = 8;

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const limit = Math.max(
    1,
    Math.min(Number.isFinite(concurrency) ? Math.floor(concurrency) : 1, items.length),
  );
  let nextIdx = 0;
  let aborted = false;
  const worker = async (): Promise<void> => {
    if (aborted || nextIdx >= items.length) return;
    const idx = nextIdx++;
    const item = items[idx];
    if (item !== undefined) {
      try {
        results[idx] = await fn(item);
      } catch (err: unknown) {
        aborted = true;
        throw err;
      }
    }
    return worker();
  };
  const settled = await Promise.allSettled(
    Array.from({ length: limit }, () => worker()),
  );
  const firstRejected = settled.find(
    (s): s is PromiseRejectedResult => s.status === "rejected",
  );
  if (firstRejected) {
    throw firstRejected.reason;
  }
  return results;
}

interface SnapshotFileInfo {
  name: string;
  mtime: Date;
  path: string;
}

async function collectSnapshotFileInfos(
  snapshotDir: string,
  snapshotFiles: string[],
): Promise<SnapshotFileInfo[]> {
  const rawInfos = await mapWithConcurrency(
    snapshotFiles,
    SNAPSHOT_IO_CONCURRENCY,
    async (file) => {
      const filePath = join(snapshotDir, file);
      try {
        const stats = await lstat(filePath);
        if (stats.isSymbolicLink() || !stats.isFile()) return null;
        return { name: file, mtime: stats.mtime, path: filePath };
      } catch (err: unknown) {
        logSnapshotIoWarning("stat snapshot", filePath, err);
        return null;
      }
    },
  );
  const fileInfos = rawInfos.filter(
    (info): info is SnapshotFileInfo => info !== null,
  );
  fileInfos.sort(
    (a, b) => a.mtime.getTime() - b.mtime.getTime() || a.name.localeCompare(b.name),
  );
  return fileInfos;
}

async function unlinkExpiredSnapshots(toDelete: string[]): Promise<number> {
  let deleted = 0;
  await mapWithConcurrency(toDelete, SNAPSHOT_IO_CONCURRENCY, async (p) => {
    try {
      await unlink(p);
      deleted++;
      await unlink(getSnapshotMetaPath(p)).catch((metaErr: unknown) => {
        if (!isEnoentError(metaErr)) {
          logSnapshotIoWarning("delete snapshot meta", getSnapshotMetaPath(p), metaErr);
        }
      });
    } catch (err: unknown) {
      logSnapshotIoWarning("delete snapshot", p, err);
    }
  });
  return deleted;
}

export async function pruneExpiredSnapshots(
  snapshotDir: string,
  maxAgeDays: number,
  maxCount: number,
  allowedIoRoots?: readonly string[],
  onRemaining?: (remaining: number) => void,
): Promise<number> {
  if (allowedIoRoots !== undefined) {
    assertSafeIoPath(snapshotDir, allowedIoRoots, { allowDirectory: true });
  }
  const dirStat = await lstat(snapshotDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return 0;
  }
  const files = await readdir(snapshotDir);
  const snapshotFiles = files.filter(isSnapshotFilename);
  if (snapshotFiles.length === 0) {
    onRemaining?.(0);
    return 0;
  }

  const fileInfos = await collectSnapshotFileInfos(snapshotDir, snapshotFiles);
  const now = Date.now();
  const maxAgeMs = maxAgeDays * 24 * 60 * 60 * 1000;
  const toDelete: string[] = [];

  for (const info of fileInfos) {
    const overAge = now - info.mtime.getTime() > maxAgeMs;
    const overCount = fileInfos.length - toDelete.length > maxCount;
    if (overAge || overCount) {
      toDelete.push(info.path);
    }
  }

  const deleted = await unlinkExpiredSnapshots(toDelete);
  if (deleted > 0) {
    process.stderr.write(
      `[AUDIT-BACKUP] Cleaned up ${String(deleted)} snapshot(s)\n`,
    );
  }
  onRemaining?.(fileInfos.length - deleted);
  return deleted;
}

export async function collectSnapshotStats(
  snapshotDir: string,
  allowedIoRoots?: readonly string[],
): Promise<{
  count: number;
  oldestAge?: string;
  totalSizeKB: number;
}> {
  if (allowedIoRoots !== undefined) {
    assertSafeIoPath(snapshotDir, allowedIoRoots, { allowDirectory: true });
  }
  const dirStat = await lstat(snapshotDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`Snapshot directory is not a regular directory: ${snapshotDir}`);
  }
  const files = await readdir(snapshotDir);
  const snapshotFiles = files.filter(isSnapshotFilename);
  let totalSize = 0;
  let validCount = 0;
  let oldestMtime: Date | undefined;

  const statsList = await mapWithConcurrency(
    snapshotFiles,
    SNAPSHOT_IO_CONCURRENCY,
    async (file) => {
      const filePath = join(snapshotDir, file);
      try {
        const stats = await lstat(filePath);
        return stats.isSymbolicLink() || !stats.isFile() ? null : stats;
      } catch (err: unknown) {
        logSnapshotIoWarning("stat snapshot", filePath, err);
        return null;
      }
    },
  );
  for (const stats of statsList) {
    if (!stats) continue;
    validCount++;
    totalSize += stats.size;
    if (!oldestMtime || stats.mtime < oldestMtime) {
      oldestMtime = stats.mtime;
    }
  }

  return {
    count: validCount,
    ...(oldestMtime && { oldestAge: oldestMtime.toISOString() }),
    totalSizeKB: Math.round(totalSize / 1024),
  };
}
