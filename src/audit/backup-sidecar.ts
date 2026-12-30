/**
 * postgres-mcp — Snapshot Metadata Sidecar & Bounded File Helpers
 *
 * Symlink-free, `ALLOWED_IO_ROOTS`-bounded sidecar I/O and shared FS helpers.
 */

import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, rename, unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import { assertSafeIoPath } from "../utils/security-utils.js";
import { exceedsJsonBracketDepth } from "../utils/type-guards.js";
import { isWinReservedDeviceName } from "../utils/validate-path.js";
import type { SnapshotContent } from "./types.js";

export const SNAPSHOT_META_EXT = ".meta.json";
const MAX_SNAPSHOT_META_BYTES = 64 * 1024;

export function assertSafeSnapshotFilename(filename: string): void {
  if (
    filename === "" ||
    filename !== basename(filename) ||
    filename.startsWith(".") ||
    filename.includes("\0") ||
    filename.includes(":") ||
    filename.includes("/") ||
    filename.includes("\\") ||
    filename.includes("..") ||
    /[. ]$/.test(filename) ||
    isWinReservedDeviceName(filename)
  ) {
    throw new Error(`Invalid snapshot filename: ${sanitizeLogText(filename)}`);
  }
}

export function getSnapshotMetaPath(snapshotPath: string): string {
  return `${snapshotPath}${SNAPSHOT_META_EXT}`;
}

function hasErrorCode(err: unknown, code: string): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    err.code === code
  );
}

export function isEnoentError(err: unknown): boolean {
  return hasErrorCode(err, "ENOENT");
}

export function logSnapshotIoWarning(
  action: string,
  path: string,
  err: unknown,
): void {
  if (isEnoentError(err)) return;
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(
    `[AUDIT-BACKUP] Failed to ${action} ${sanitizeLogText(path)}: ${sanitizeLogText(msg)}\n`,
  );
}

/**
 * Tighten directory permissions using an `O_DIRECTORY | O_NOFOLLOW` descriptor
 * so POSIX callers cannot follow a symlink swapped between `lstat` and `chmod`.
 */
export async function chmodDirNoFollow(
  dirPath: string,
  mode: number,
): Promise<void> {
  if (process.platform === "win32") return;
  const flags =
    fsConstants.O_RDONLY |
    (fsConstants.O_DIRECTORY ?? 0) |
    (fsConstants.O_NOFOLLOW ?? 0);
  try {
    const fh = await open(dirPath, flags);
    try {
      const st = await fh.stat();
      if (!st.isDirectory()) return;
      await fh.chmod(mode);
    } finally {
      await fh.close();
    }
  } catch (err: unknown) {
    if (hasErrorCode(err, "ENOSYS") || hasErrorCode(err, "EINVAL")) return;
    if (hasErrorCode(err, "ELOOP") || hasErrorCode(err, "ENOTDIR")) throw err;
    logSnapshotIoWarning("chmod directory", dirPath, err);
  }
}

/**
 * Read a regular file up to `maxBytes` without following symlinks.
 * [BOUNDARY]: Callers must validate `filePath` with `assertSafeIoPath()` against `ALLOWED_IO_ROOTS` before invoking.
 * [INVARIANT]: Uses `O_NOFOLLOW` when supported (falling back to `lstat` + `dev`/`ino` check on Windows where `O_NOFOLLOW === 0`); returns `null` on symlink, non-file, oversized file, or `ENOENT` when `allowEnoent` is true.
 */
export async function readBoundedNoFollowFile(
  filePath: string,
  maxBytes: number,
  allowEnoent: boolean,
): Promise<Buffer | null> {
  const noFollowFlag = fsConstants.O_NOFOLLOW ?? 0;
  const linkStat =
    noFollowFlag === 0
      ? await lstat(filePath, { bigint: true }).catch((err: unknown) => {
          if (allowEnoent && isEnoentError(err)) return null;
          throw err;
        })
      : null;
  if (noFollowFlag === 0 && (!linkStat || linkStat.isSymbolicLink())) {
    return null;
  }
  let fh;
  try {
    fh = await open(filePath, fsConstants.O_RDONLY | noFollowFlag);
  } catch (err: unknown) {
    if (allowEnoent && isEnoentError(err)) return null;
    if (hasErrorCode(err, "ELOOP")) {
      return null;
    }
    throw err;
  }
  try {
    const fileStat = await fh.stat({ bigint: true });
    if (!fileStat.isFile() || fileStat.size > BigInt(maxBytes)) return null;
    if (
      linkStat !== null &&
      linkStat.ino !== 0n &&
      (fileStat.dev !== linkStat.dev || fileStat.ino !== linkStat.ino)
    ) {
      return null;
    }
    const expectedSize = Number(fileStat.size);
    if (expectedSize === 0) {
      const probe = Buffer.allocUnsafe(1);
      const { bytesRead } = await fh.read(probe, 0, 1, null);
      if (bytesRead === 0) return Buffer.alloc(0);
      if (maxBytes < 1) return null;
      return await readRemainingChunks(
        fh,
        [Buffer.from(probe.subarray(0, bytesRead))],
        bytesRead,
        maxBytes,
      );
    }
    const buf = Buffer.allocUnsafe(expectedSize);
    // Sequential single-fd chunk reads stay recursive to satisfy `no-await-in-loop`.
    const fillBuffer = async (total: number): Promise<number> => {
      if (total >= expectedSize) return total;
      const { bytesRead } = await fh.read(buf, total, expectedSize - total, null);
      if (bytesRead === 0) return total;
      return fillBuffer(total + bytesRead);
    };
    let total = await fillBuffer(0);
    if (total < expectedSize) return buf.subarray(0, total);
    const overflow = Buffer.allocUnsafe(1);
    const { bytesRead: extra } = await fh.read(overflow, 0, 1, null);
    if (extra === 0) return buf;
    total += extra;
    if (total > maxBytes) return null;
    return await readRemainingChunks(
      fh,
      [buf, Buffer.from(overflow.subarray(0, extra))],
      total,
      maxBytes,
    );
  } finally {
    await fh.close();
  }
}

async function readRemainingChunks(
  fh: Awaited<ReturnType<typeof open>>,
  initial: Buffer[],
  initialTotal: number,
  maxBytes: number,
): Promise<Buffer | null> {
  const chunks = [...initial];
  const tail = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes));
  const readMore = async (total: number): Promise<Buffer | null> => {
    const res = await fh.read(tail, 0, tail.length, null);
    if (res.bytesRead === 0) {
      return chunks.length === 1
        ? (chunks[0] ?? Buffer.alloc(0))
        : Buffer.concat(chunks, total);
    }
    const nextTotal = total + res.bytesRead;
    if (nextTotal > maxBytes) return null;
    chunks.push(Buffer.from(tail.subarray(0, res.bytesRead)));
    return readMore(nextTotal);
  };
  return readMore(initialTotal);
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
  assertSafeSnapshotFilename(filename);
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
  const text = raw.toString("utf-8");
  if (exceedsJsonBracketDepth(text, 64)) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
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
    typeof parsed.sizeBytes !== "number" ||
    !Number.isFinite(parsed.sizeBytes) ||
    parsed.sizeBytes < 0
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
    ...("rowCount" in parsed &&
    typeof parsed.rowCount === "number" &&
    Number.isFinite(parsed.rowCount) &&
    parsed.rowCount >= -1
      ? { rowCount: parsed.rowCount }
      : {}),
    ...("totalSizeBytes" in parsed &&
    typeof parsed.totalSizeBytes === "number" &&
    Number.isFinite(parsed.totalSizeBytes) &&
    parsed.totalSizeBytes >= 0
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

/**
 * Write a snapshot's lightweight JSON metadata sidecar atomically (`0o600` temp file + rename).
 * [SIDE-EFFECT]: Validates `metaPath` against `allowedIoRoots` when provided and writes via `O_CREAT | O_EXCL | O_NOFOLLOW`.
 * [INVARIANT]: Best-effort non-throwing contract for I/O errors after `assertSafeIoPath()` validation (throws if `metaPath` is outside `allowedIoRoots`): logs failures via `logSnapshotIoWarning` and unlinks any temp file created.
 */
export async function writeSnapshotMetadataSidecar(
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
      if (process.platform !== "win32") {
        await fh.chmod(0o600);
      }
    } finally {
      await fh.close();
    }
    await rename(tmpMetaPath, metaPath);
    createdTmp = false;
  } catch (err: unknown) {
    if (createdTmp) {
      await unlink(tmpMetaPath).catch((cleanupErr: unknown) => {
        logSnapshotIoWarning(
          "remove temp snapshot meta",
          tmpMetaPath,
          cleanupErr,
        );
      });
    }
    logSnapshotIoWarning("write snapshot meta", metaPath, err);
  }
}
