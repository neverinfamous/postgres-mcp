/**
 * postgres-mcp — Snapshot Filesystem I/O Helpers
 *
 * Symlink-free, `ALLOWED_IO_ROOTS`-bounded snapshot storage I/O.
 */

import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  chmod,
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
import {
  DEFAULT_MAX_DATA_SIZE_BYTES,
  parseSnapshotContent,
} from "./backup-capture.js";
import type { SnapshotContent } from "./types.js";

const gzipAsync = promisify(gzipCb);
const gunzipAsync = promisify<Buffer, ZlibOptions, Buffer>(gunzipCb);

export const MAX_SNAPSHOT_DECOMPRESS_BYTES =
  DEFAULT_MAX_DATA_SIZE_BYTES + 2 * 1024 * 1024;
export const SNAPSHOT_EXT = ".snapshot.json.gz";
export const SNAPSHOT_EXT_LEGACY = ".snapshot.json";
export const SNAPSHOT_META_EXT = ".meta.json";
const MAX_SNAPSHOT_META_BYTES = 64 * 1024;

export function getSnapshotMetaPath(snapshotPath: string): string {
  return `${snapshotPath}${SNAPSHOT_META_EXT}`;
}

export function isSnapshotFilename(filename: string): boolean {
  return (
    filename.endsWith(SNAPSHOT_EXT) || filename.endsWith(SNAPSHOT_EXT_LEGACY)
  );
}

export function isEnoentError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    err.code === "ENOENT"
  );
}

function logSnapshotIoWarning(action: string, path: string, err: unknown): void {
  if (isEnoentError(err)) return;
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(
    `[AUDIT-BACKUP] Failed to ${action} ${sanitizeLogText(path)}: ${sanitizeLogText(msg)}\n`,
  );
}

export async function safeChmod(targetPath: string, mode: number): Promise<void> {
  try {
    await chmod(targetPath, mode);
  } catch (err: unknown) {
    const code =
      typeof err === "object" && err !== null && "code" in err
        ? err.code
        : undefined;
    if (code === "ENOSYS" || code === "EINVAL") return;
    logSnapshotIoWarning("chmod", targetPath, err);
  }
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
  await safeChmod(snapshotDir, 0o700);
}

async function readBoundedNoFollowFile(
  filePath: string,
  maxBytes: number,
  allowEnoent: boolean,
): Promise<Buffer | null> {
  const noFollowFlag = fsConstants.O_NOFOLLOW ?? 0;
  const linkStat = noFollowFlag === 0
    ? await lstat(filePath).catch((err: unknown) => {
        if (allowEnoent && isEnoentError(err)) return null;
        throw err;
      })
    : null;
  if (noFollowFlag === 0 && (!linkStat || linkStat.isSymbolicLink())) return null;
  let fh;
  try {
    fh = await open(filePath, fsConstants.O_RDONLY | noFollowFlag);
  } catch (err: unknown) {
    if (allowEnoent && isEnoentError(err)) return null;
    if (err instanceof Error && "code" in err && (err as { code?: unknown }).code === "ELOOP") return null;
    throw err;
  }
  try {
    const fileStat = await fh.stat();
    if (!fileStat.isFile() || fileStat.size > maxBytes) return null;
    if (linkStat !== null && linkStat.ino !== 0 && (fileStat.dev !== linkStat.dev || fileStat.ino !== linkStat.ino)) return null;
    const chunks: Buffer[] = [];
    const buf = Buffer.allocUnsafe(Math.min(Math.max(fileStat.size, 65_536), 1_048_576));
    const readLoop = async (total: number): Promise<Buffer | null> => {
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (bytesRead === 0) return Buffer.concat(chunks, total);
      const nextTotal = total + bytesRead;
      if (nextTotal > maxBytes) return null;
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      return readLoop(nextTotal);
    };
    return await readLoop(0);
  } finally {
    await fh.close();
  }
}

export async function readDecompressedSnapshotFile(
  snapshotDir: string,
  filename: string,
  allowedIoRoots: readonly string[] | undefined,
): Promise<SnapshotContent | null> {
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
  return parseSnapshotContent(JSON.parse(decompressed.toString("utf-8")));
}

/**
 * Read a snapshot's lightweight JSON metadata sidecar if present.
 * Returns `null` when absent, oversized, symlinked, or malformed so callers can fall back to full decompression.
 */
export async function readSnapshotMetadataSidecar(
  snapshotDir: string,
  filename: string,
  allowedIoRoots: readonly string[] | undefined,
): Promise<SnapshotContent["metadata"] | null> {
  const metaPath = getSnapshotMetaPath(join(snapshotDir, filename));
  if (allowedIoRoots !== undefined) {
    assertSafeIoPath(metaPath, allowedIoRoots);
  }
  const raw = await readBoundedNoFollowFile(
    metaPath,
    MAX_SNAPSHOT_META_BYTES,
    true,
  );
  return raw === null ? null : parseSnapshotMetadataSidecar(raw);
}

function parseSnapshotMetadataSidecar(
  raw: Buffer,
): SnapshotContent["metadata"] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf-8"));
  } catch {
    return null;
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("timestamp" in parsed) ||
    typeof parsed.timestamp !== "string" ||
    !("tool" in parsed) ||
    typeof parsed.tool !== "string" ||
    !("target" in parsed) ||
    typeof parsed.target !== "string" ||
    !("schema" in parsed) ||
    typeof parsed.schema !== "string" ||
    !("type" in parsed) ||
    (parsed.type !== "ddl" && parsed.type !== "ddl+data") ||
    !("requestId" in parsed) ||
    typeof parsed.requestId !== "string" ||
    !("sizeBytes" in parsed) ||
    typeof parsed.sizeBytes !== "number"
  ) {
    return null;
  }
  return {
    timestamp: parsed.timestamp,
    tool: parsed.tool,
    target: parsed.target,
    schema: parsed.schema,
    type: parsed.type,
    requestId: parsed.requestId,
    sizeBytes: parsed.sizeBytes,
    ...("rowCount" in parsed && typeof parsed.rowCount === "number"
      ? { rowCount: parsed.rowCount }
      : {}),
    ...("totalSizeBytes" in parsed && typeof parsed.totalSizeBytes === "number"
      ? { totalSizeBytes: parsed.totalSizeBytes }
      : {}),
    ...("dataSkipped" in parsed && typeof parsed.dataSkipped === "boolean"
      ? { dataSkipped: parsed.dataSkipped }
      : {}),
    ...("dataSkippedReason" in parsed &&
    typeof parsed.dataSkippedReason === "string"
      ? { dataSkippedReason: parsed.dataSkippedReason }
      : {}),
  };
}

async function writeSnapshotMetadataSidecar(
  filePath: string,
  metadata: SnapshotContent["metadata"],
  allowedIoRoots: readonly string[] | undefined,
): Promise<void> {
  const metaPath = getSnapshotMetaPath(filePath);
  if (allowedIoRoots !== undefined) {
    assertSafeIoPath(metaPath, allowedIoRoots);
  }
  const tmpMetaPath = `${metaPath}.${randomUUID()}.tmp`;
  const writeFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW ?? 0);
  const payload = JSON.stringify(metadata);
  let createdTmp = false;
  try {
    const fh = await open(tmpMetaPath, writeFlags, 0o600);
    createdTmp = true;
    try {
      await fh.writeFile(payload, "utf-8");
    } finally {
      await fh.close();
    }
    await safeChmod(tmpMetaPath, 0o600);
    await rename(tmpMetaPath, metaPath);
  } catch (err: unknown) {
    if (createdTmp) {
      await unlink(tmpMetaPath).catch((cleanupErr: unknown) => {
        logSnapshotIoWarning("remove temp snapshot meta", tmpMetaPath, cleanupErr);
      });
    }
    logSnapshotIoWarning("write snapshot meta", metaPath, err);
  }
}

export async function queueCompressedSnapshotWrite(
  snapshotDir: string,
  filename: string,
  content: SnapshotContent,
  pendingWrites: Set<Promise<void>>,
  allowedIoRoots: readonly string[] | undefined,
  onWriteSuccess?: () => Promise<void>,
): Promise<void> {
  const filePath = join(snapshotDir, filename);
  if (allowedIoRoots !== undefined) {
    assertSafeIoPath(filePath, allowedIoRoots);
  }
  content.metadata.sizeBytes = 0;
  const initialJson = JSON.stringify(content, null, 2);
  const sizeBytes = Buffer.byteLength(initialJson, "utf-8");
  content.metadata.sizeBytes = sizeBytes;
  const needle = '"sizeBytes": 0';
  const idx = initialJson.indexOf(needle);
  const finalJson =
    idx !== -1
      ? `${initialJson.slice(0, idx)}"sizeBytes": ${String(sizeBytes)}${initialJson.slice(idx + needle.length)}`
      : JSON.stringify(content, null, 2);

  const compressed = await gzipAsync(Buffer.from(finalJson, "utf-8"));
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
      } finally {
        await fh.close();
      }
      await safeChmod(tmpPath, 0o600);
      await rename(tmpPath, filePath);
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
  let nextIdx = 0;
  const worker = async (): Promise<void> => {
    const idx = nextIdx++;
    if (idx >= items.length) return;
    const item = items[idx];
    if (item !== undefined) {
      results[idx] = await fn(item);
    }
    return worker();
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, () => worker()),
  );
  return results;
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
  if (snapshotFiles.length === 0) return 0;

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
    (info): info is { name: string; mtime: Date; path: string } =>
      info !== null,
  );
  fileInfos.sort(
    (a, b) => a.mtime.getTime() - b.mtime.getTime() || a.name.localeCompare(b.name),
  );

  const now = Date.now();
  const maxAgeMs = maxAgeDays * 24 * 60 * 60 * 1000;
  const toDelete: string[] = [];

  for (const info of fileInfos) {
    const age = now - info.mtime.getTime();
    const overAge = age > maxAgeMs;
    const remaining = fileInfos.length - toDelete.length;
    const overCount = remaining > maxCount;
    if (overAge || overCount) {
      toDelete.push(info.path);
    }
  }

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
