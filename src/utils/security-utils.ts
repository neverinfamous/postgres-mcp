/**
 * postgres-mcp — Filesystem Boundary Sandbox (`ALLOWED_IO_ROOTS`)
 *
 * Enforces symlink-aware realpath containment for all host-side filesystem
 * operations (audit logs, pre-mutation snapshots, SystemDb sidecar, and
 * explicit client-side import/export paths).
 */

import {
  dirname,
  isAbsolute,
  join,
  parse as pathParse,
  relative,
  resolve,
  sep,
} from "node:path";
import { lstatSync, statSync } from "node:fs";
import { ErrorCategory } from "../types/error-types.js";
import { ConfigurationError, PostgresMcpError } from "../types/errors.js";
import { logger } from "./logger.js";
import { stripUnsafeControlChars } from "./log-sanitizer.js";
import { getUnsafeWin32PathReason, resolveRealpath } from "./validate-path.js";

/**
 * Thrown when a filesystem path violates `ALLOWED_IO_ROOTS` containment or syntax invariants.
 */
export class IoPathError extends PostgresMcpError {
  constructor(message: string) {
    super(message, "SECURITY_ERROR", ErrorCategory.VALIDATION, {
      suggestion:
        "Ensure the target path is within one of the configured ALLOWED_IO_ROOTS directories.",
      recoverable: false,
    });
    this.name = "IoPathError";
  }
}

export const DEFAULT_IO_EXTENSIONS: readonly string[] = [
  ".sql",
  ".csv",
  ".tsv",
  ".txt",
  ".dump",
  ".json",
  ".jsonl",
  ".gz",
  ".sqlite",
  ".sqlite3",
];

export interface SafeIoPathOptions {
  /** Restrict filename extension to `allowedExtensions` (default: false for internal audit/snapshot paths) */
  validateExtension?: boolean;
  /** Custom allowed extensions when `validateExtension` is true */
  allowedExtensions?: readonly string[];
  /** Allow non-hidden directory targets such as `snapshots/` (default: false) */
  allowDirectory?: boolean;
}

function assertValidIoPathSyntax(
  targetPath: string,
  options: SafeIoPathOptions,
): void {
  if (targetPath.trim() === "") {
    throw new IoPathError("Security: path must not be empty.");
  }
  if (targetPath.includes("\x00")) {
    throw new IoPathError("Security: path must not contain null bytes.");
  }
  if (targetPath.startsWith("file:") || targetPath.includes("?")) {
    throw new IoPathError(
      "Security: file: URIs and query parameters are not allowed.",
    );
  }

  const unsafeWin32Reason = getUnsafeWin32PathReason(targetPath);
  if (unsafeWin32Reason !== undefined) {
    throw new IoPathError(unsafeWin32Reason);
  }

  const segments = targetPath.replace(/\\/g, "/").split("/");
  if (segments.some((s) => s === "..")) {
    throw new IoPathError("Security: Path traversal (..) detected.");
  }

  const nonEmptySegments = segments.filter(Boolean);
  const base = nonEmptySegments[nonEmptySegments.length - 1];
  if (!base) {
    throw new IoPathError("Security: Invalid path structure.");
  }
  if (base.startsWith(".")) {
    throw new IoPathError("Security: Cannot access hidden files or dotfiles.");
  }

  if (options.validateExtension === true) {
    const exts = options.allowedExtensions ?? DEFAULT_IO_EXTENSIONS;
    const lowerBase = base.toLowerCase();
    if (!exts.some((ext) => lowerBase.endsWith(ext.toLowerCase()))) {
      throw new IoPathError(
        `Security: Invalid file extension. Allowed extensions are: ${exts.join(", ")}`,
      );
    }
  }
}

function resolveIterativeRealpath(resolved: string): string {
  const fsRoot = pathParse(resolved).root;
  let currentDir = resolved;
  let existingRealPath = "";

  while (currentDir !== fsRoot) {
    try {
      existingRealPath = resolveRealpath(currentDir);
      break;
    } catch {
      currentDir = dirname(currentDir);
    }
  }

  if (!existingRealPath) {
    try {
      existingRealPath = resolveRealpath(currentDir);
    } catch {
      existingRealPath = currentDir;
    }
  }

  const remainder = relative(currentDir, resolved);
  return remainder ? join(existingRealPath, remainder) : existingRealPath;
}

const SAFE_ROOTS_TTL_MS = 5_000;
const safeRootsCache = new Map<
  string,
  { readonly roots: readonly string[]; readonly expiresAt: number }
>();

function resolveSafeRoots(allowedRoots: readonly string[]): readonly string[] {
  const key = allowedRoots.join("\0");
  const now = Date.now();
  const cached = safeRootsCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.roots;
  }
  const roots = allowedRoots.map((root) => {
    try {
      return resolveRealpath(resolve(root));
    } catch {
      return resolve(root);
    }
  });
  if (safeRootsCache.size >= 32) {
    safeRootsCache.clear();
  }
  safeRootsCache.set(key, { roots, expiresAt: now + SAFE_ROOTS_TTL_MS });
  return roots;
}

function assertWithinIoRoots(
  finalTargetPath: string,
  targetPath: string,
  allowedRoots: readonly string[],
): void {
  if (allowedRoots.length === 0) {
    throw new IoPathError(
      "No allowed input/output roots configured for sandbox boundary. Configure ALLOWED_IO_ROOTS or pass --allowed-io-roots with absolute directory paths.",
    );
  }

  const safeRoots = resolveSafeRoots(allowedRoots);

  const matchingRels: string[] = [];
  for (const root of safeRoots) {
    let rel = relative(root, finalTargetPath);
    if (isAbsolute(rel) && process.platform === "win32") {
      rel = relative(root.toLowerCase(), finalTargetPath.toLowerCase());
    }
    if (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel)) {
      matchingRels.push(rel);
    }
  }

  if (matchingRels.length === 0) {
    throw new IoPathError(
      `Directory path escapes allowed sandbox boundaries: ${targetPath}`,
    );
  }

  const hasNonHiddenRootPath = matchingRels.some(
    (rel) =>
      rel === "" ||
      !rel.split(/[\\/]/).some((segment) => segment.startsWith(".")),
  );
  if (!hasNonHiddenRootPath) {
    throw new IoPathError(
      "Security: Cannot access hidden files or directories.",
    );
  }
}

/**
 * Validate that `targetPath` resolves strictly inside at least one configured `allowedRoots` directory
 * without traversing symlinks, dotfiles, or Win32 device/ADS namespaces.
 */
export function assertSafeIoPath(
  targetPath: string,
  allowedRoots: readonly string[],
  options: SafeIoPathOptions = {},
): string {
  assertValidIoPathSyntax(targetPath, options);

  const resolved = resolve(targetPath);
  // [INVARIANT]: Check leaf lstat before realpath resolution so symlinks targeting inside allowedRoots are still rejected.
  const existingStats = lstatSync(resolved, { throwIfNoEntry: false });
  if (existingStats?.isSymbolicLink()) {
    throw new IoPathError(
      `Symlinks are strictly forbidden for file operations: ${targetPath}`,
    );
  }
  if (
    existingStats?.isDirectory() &&
    options.allowDirectory !== true
  ) {
    throw new IoPathError(
      `Expected a file path but found a directory: ${targetPath}`,
    );
  }

  const finalTargetPath = resolveIterativeRealpath(resolved);
  assertWithinIoRoots(finalTargetPath, targetPath, allowedRoots);
  return finalTargetPath;
}

function assertSafeAllowedIoRoot(p: string): void {
  const win32Reason = getUnsafeWin32PathReason(p);
  if (win32Reason !== undefined) {
    throw new ConfigurationError(`Unsafe root path: ${win32Reason}`);
  }
}

function parseJsonAllowedIoRoots(raw: string): string[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new ConfigurationError("Must be a JSON array of absolute paths");
  }
  const normalized: string[] = [];
  for (const item of parsed) {
    if (typeof item !== "string") {
      throw new ConfigurationError("Must be a JSON array of absolute paths");
    }
    if (item.length > 4096) {
      throw new ConfigurationError("Path exceeds 4096 character limit");
    }
    if (stripUnsafeControlChars(item) !== item) {
      throw new ConfigurationError("Path contains control characters");
    }
    if (item === "" || item.trim() !== item) {
      throw new ConfigurationError("Must be a JSON array of absolute paths");
    }
    // [INVARIANT]: Run assertSafeAllowedIoRoot before isAbsolute so Win32 device/UNC hazards fail with "Unsafe root path" on POSIX where isAbsolute() is false.
    assertSafeAllowedIoRoot(item);
    if (!isAbsolute(item)) {
      throw new ConfigurationError("Must be a JSON array of absolute paths");
    }
    normalized.push(item);
  }
  return normalized;
}

/**
 * Parse and validate `ALLOWED_IO_ROOTS` / `--allowed-io-roots` (JSON array or comma-separated absolute paths).
 */
export function parseAllowedIoRoots(
  raw: string | undefined,
): string[] | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;

  if (raw.length > 51_200) {
    throw new ConfigurationError(
      "ALLOWED_IO_ROOTS configuration exceeds size limit (50KB)",
    );
  }

  let paths: string[];
  try {
    if (raw.trim().startsWith("[")) {
      paths = parseJsonAllowedIoRoots(raw);
    } else {
      const segments = raw.split(",");
      for (const segment of segments) {
        if (segment.length > 4096) {
          throw new ConfigurationError("Path exceeds 4096 character limit");
        }
        if (stripUnsafeControlChars(segment) !== segment) {
          throw new ConfigurationError("Path contains control characters");
        }
      }
      paths = segments.map((s) => s.trim()).filter(Boolean);
      if (paths.length === 0) {
        throw new ConfigurationError("All paths must be absolute");
      }
      // [INVARIANT]: Run assertSafeAllowedIoRoot before isAbsolute so Win32 device/UNC hazards fail with "Unsafe root path" on POSIX where isAbsolute() is false.
      for (const p of paths) assertSafeAllowedIoRoot(p);
      if (paths.some((p) => !isAbsolute(p))) {
        throw new ConfigurationError("All paths must be absolute");
      }
    }
  } catch (e: unknown) {
    const errMsg = e instanceof Error ? e.message : String(e);
    throw new ConfigurationError(
      `Invalid ALLOWED_IO_ROOTS configuration: ${errMsg}`,
      undefined,
      {
        code: "CONFIG_ERROR",
        ...(e instanceof Error ? { cause: e } : {}),
      },
    );
  }

  for (const p of paths) {
    try {
      if (!statSync(p, { throwIfNoEntry: false })) {
        logger.warn(`ALLOWED_IO_ROOTS path does not exist yet: ${p}`);
      }
    } catch (e: unknown) {
      const errMsg = e instanceof Error ? e.message : String(e);
      throw new ConfigurationError(
        `Invalid ALLOWED_IO_ROOTS path '${p}': ${errMsg}`,
        undefined,
        { code: "CONFIG_ERROR", ...(e instanceof Error ? { cause: e } : {}) },
      );
    }
  }

  return paths;
}
