/**
 * postgres-mcp — TOCTOU-Safe Bounded Regular File Reader
 *
 * Shared CLI file-loading boundary for `--config` and `--patroni-tls-*`.
 */

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  type BigIntStats,
} from "node:fs";
import { dirname, parse, resolve } from "node:path";
import { ConfigurationError } from "../types/index.js";
import { logger } from "../utils/logger.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import { getUnsafeWin32PathReason } from "../utils/validate-path.js";
import { getInvalidRawCliPathReason } from "./option-parsers.js";

export const MAX_CLI_FILE_BYTES = 1_048_576; // 1 MiB
const READ_CHUNK_BYTES = 65_536;

function assertNoAncestorSymlinks(resolvedPath: string, label: string, displayPath: string): void {
  const { root } = parse(resolvedPath);
  let current = dirname(resolvedPath);
  while (current !== root && current !== "") {
    const dirStat = lstatSync(current, { throwIfNoEntry: false });
    if (!dirStat) {
      throw new ConfigurationError(`${label} file not found: ${displayPath}`);
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new ConfigurationError(
        `${label} must be a regular non-symlink file: ${displayPath}`,
      );
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function readFdBounded(
  fd: number,
  maxBytes: number,
  label: string,
  displayPath: string,
): string {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const buf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  while (true) {
    const remainingWithSentinel = Math.min(
      READ_CHUNK_BYTES,
      maxBytes - totalBytes + 1,
    );
    const bytesRead = readSync(fd, buf, 0, remainingWithSentinel, null);
    if (bytesRead === 0) break;
    totalBytes += bytesRead;
    if (totalBytes > maxBytes) {
      throw new ConfigurationError(
        `${label} exceeds ${String(maxBytes)} byte limit: ${displayPath}`,
      );
    }
    chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
  }
  return Buffer.concat(chunks, totalBytes).toString("utf-8");
}

function mapReadError(err: unknown, label: string, displayPath: string): never {
  if (err instanceof ConfigurationError) {
    throw err;
  }
  const code =
    err instanceof Error && "code" in err && typeof err.code === "string"
      ? err.code
      : "";
  if (code === "ENOENT") {
    throw new ConfigurationError(`${label} file not found: ${displayPath}`);
  }
  if (code === "ELOOP" || code === "EISDIR") {
    throw new ConfigurationError(
      `${label} must be a regular non-symlink file: ${displayPath}`,
    );
  }
  const msg = err instanceof Error ? err.message : String(err);
  throw new ConfigurationError(
    `Failed to read ${label} '${displayPath}': ${sanitizeLogText(msg)}`,
    undefined,
    err instanceof Error ? { cause: err } : undefined,
  );
}

function assertLeafRegularFile(
  resolvedPath: string,
  label: string,
  displayPath: string,
): BigIntStats {
  const preStat = lstatSync(resolvedPath, {
    bigint: true,
    throwIfNoEntry: false,
  });
  if (!preStat) {
    throw new ConfigurationError(`${label} file not found: ${displayPath}`);
  }
  if (preStat.isSymbolicLink() || !preStat.isFile()) {
    throw new ConfigurationError(
      `${label} must be a regular non-symlink file: ${displayPath}`,
    );
  }
  return preStat;
}

function verifyOpenedFileIdentity(
  fd: number,
  preStat: BigIntStats,
  resolvedPath: string,
  maxBytes: number,
  label: string,
  displayPath: string,
): void {
  const st = fstatSync(fd, { bigint: true });
  if (!st.isFile()) {
    throw new ConfigurationError(
      `${label} must be a regular non-symlink file: ${displayPath}`,
    );
  }
  if (
    preStat.ino !== 0n &&
    (st.dev !== preStat.dev || st.ino !== preStat.ino)
  ) {
    throw new ConfigurationError(
      `${label} changed during read (TOCTOU mismatch): ${displayPath}`,
    );
  }
  const postStat = lstatSync(resolvedPath, { bigint: true, throwIfNoEntry: false });
  if (!postStat || postStat.isSymbolicLink() || !postStat.isFile()) {
    throw new ConfigurationError(
      `${label} must be a regular non-symlink file: ${displayPath}`,
    );
  }
  if (
    postStat.ino !== 0n &&
    (st.dev !== postStat.dev || st.ino !== postStat.ino)
  ) {
    throw new ConfigurationError(
      `${label} changed during read (TOCTOU mismatch): ${displayPath}`,
    );
  }
  if (st.size > BigInt(maxBytes)) {
    throw new ConfigurationError(
      `${label} exceeds ${String(maxBytes)} byte limit (${String(st.size)} bytes): ${displayPath}`,
    );
  }
}

/**
 * [BOUNDARY]: Reads a regular non-symlink file with unconditional `lstatSync`,
 * ancestor symlink checks, `O_NOFOLLOW` | `O_NONBLOCK`, `fstatSync` identity
 * verification, and a bounded `readSync` loop capped at `maxBytes`.
 */
export function readBoundedRegularFile(
  filePath: string,
  maxBytes: number,
  label: string,
): string {
  const rawPathReason = getInvalidRawCliPathReason(filePath);
  if (rawPathReason !== undefined) {
    const detail =
      rawPathReason === "contains control characters"
        ? ` (${sanitizeLogText(filePath.slice(0, 256))})`
        : "";
    throw new ConfigurationError(
      `Invalid ${label} path: ${rawPathReason}${detail}`,
    );
  }
  const trimmed = filePath.trim();
  const safeDisplayPath = sanitizeLogText(trimmed);
  if (trimmed === "") {
    throw new ConfigurationError(`Invalid ${label} path: empty`);
  }
  const win32Reason = getUnsafeWin32PathReason(trimmed);
  if (win32Reason !== undefined) {
    throw new ConfigurationError(
      `Unsafe ${label} path (${win32Reason}): ${safeDisplayPath}`,
    );
  }
  const resolved = resolve(trimmed);

  let fd: number | undefined;
  try {
    assertNoAncestorSymlinks(resolved, label, safeDisplayPath);
    const preStat = assertLeafRegularFile(resolved, label, safeDisplayPath);

    fd = openSync(
      resolved,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    verifyOpenedFileIdentity(fd, preStat, resolved, maxBytes, label, safeDisplayPath);
    return readFdBounded(fd, maxBytes, label, safeDisplayPath);
  } catch (err: unknown) {
    return mapReadError(err, label, safeDisplayPath);
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch (closeErr: unknown) {
        logger.debug(`Failed to close ${label} descriptor`, {
          error: closeErr instanceof Error ? closeErr.message : String(closeErr),
        });
      }
    }
  }
}
