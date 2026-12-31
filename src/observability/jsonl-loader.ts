/**
 * postgres-mcp — Split-Path Read-Only JSONL Audit Delta Loader
 *
 * [INTENT]: Allows a containerized `postgres-mcp-exporter` to ingest live tool
 * call/error/token telemetry from a Windows host's `logs/mcp-audit.jsonl` over a
 * read-only WSL2 `9p` bind mount (`:ro`) without ever opening host SQLite WAL
 * `-shm` shared-memory files across OS kernels.
 * [BOUNDARY]: Enforces `assertSafeIoPath()` when `allowedIoRoots` is provided,
 * `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, `lstatSync`/`fstatSync` `{ bigint: true }`
 * regular-file checks (and `dev`/`ino` equality whenever `postStat.ino !== 0n`), and bounded 64 KB chunks, 256K UTF-16 code-unit lines, and 1 MiB per-poll read caps so oversized or rotated
 * files never stall scrapes or leak symlinks.
 */

import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  type BigIntStats,
} from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import { logger } from "../utils/logger.js";
import { assertSafeIoPath } from "../utils/security-utils.js";
import {
  asNumber,
  asOptionalString,
  asString,
  exceedsJsonBracketDepth,
  isRecord,
} from "../utils/type-guards.js";

const READ_CHUNK_BYTES = 64 * 1024;
const MAX_LINE_CHARS = 256 * 1024;
const MAX_DELTA_READ_BYTES = 1024 * 1024;

export interface JsonlMetricDelta {
  tool: string;
  durationMs: number;
  success: boolean;
  inputTokens: number;
  outputTokens: number;
  errorCategory: string | undefined;
}

interface ParseStats {
  skippedCount: number;
  firstError?: string;
}

function parseJsonlDeltaLine(
  line: string,
  parseStats: ParseStats,
): JsonlMetricDelta | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > MAX_LINE_CHARS) {
    parseStats.skippedCount++;
    parseStats.firstError ??= `Oversized JSONL line exceeded ${String(MAX_LINE_CHARS)} chars`;
    return null;
  }
  if (exceedsJsonBracketDepth(trimmed, 64)) {
    parseStats.skippedCount++;
    parseStats.firstError ??= "JSONL line exceeded maximum nesting depth (64)";
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err: unknown) {
    parseStats.skippedCount++;
    parseStats.firstError ??= sanitizeLogText(
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
  if (!isRecord(parsed)) return null;
  const tool = asString(parsed["tool"]);
  if (tool === "") return null;
  const durationMs = asNumber(parsed["durationMs"]);
  const success = parsed["success"] !== false;
  const inputTokens = asNumber(parsed["inputTokens"]);
  const outputTokens = asNumber(parsed["tokenEstimate"]);
  const errorCategory = asOptionalString(parsed["errorCategory"]);
  return {
    tool,
    durationMs,
    success,
    inputTokens,
    outputTokens,
    errorCategory,
  };
}

export class JsonlDeltaLoader {
  private readonly filePath: string;
  private readonly allowedIoRoots: readonly string[] | undefined;
  private byteOffset = 0;
  private lastIno: bigint | null = null;
  private trailingPartial = "";
  private discardingOversizedLine = false;
  private decoder = new StringDecoder("utf8");

  constructor(filePath: string, allowedIoRoots?: readonly string[]) {
    if (allowedIoRoots !== undefined) {
      assertSafeIoPath(filePath, allowedIoRoots);
    }
    this.filePath = filePath;
    this.allowedIoRoots = allowedIoRoots;
  }

  private openVerifiedFile(): { fd: number; stat: BigIntStats } | null {
    const noFollow = fsConstants.O_NOFOLLOW ?? 0;
    const nonBlock = fsConstants.O_NONBLOCK ?? 0;
    const openFlags = fsConstants.O_RDONLY | noFollow | nonBlock;
    let fd: number;
    try {
      fd = openSync(this.filePath, openFlags);
    } catch (err: unknown) {
      const code = isRecord(err) ? asOptionalString(err["code"]) : undefined;
      if (code === "ENOENT" || code === "ELOOP" || code === "EISDIR") return null;
      throw err;
    }
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile()) {
        closeSync(fd);
        return null;
      }
      const postStat = lstatSync(this.filePath, { bigint: true });
      if (postStat.isSymbolicLink() || !postStat.isFile()) {
        closeSync(fd);
        return null;
      }
      // [BOUNDARY]: Skip dev/ino equality only on filesystems reporting synthetic zero inodes (postStat.ino === 0n).
      if (
        postStat.ino !== 0n &&
        (stat.dev !== postStat.dev || stat.ino !== postStat.ino)
      ) {
        closeSync(fd);
        return null;
      }
      return { fd, stat };
    } catch (err: unknown) {
      closeSync(fd);
      const code = isRecord(err) ? asOptionalString(err["code"]) : undefined;
      if (code === "ENOENT") return null;
      throw err;
    }
  }

  /**
   * Read newly appended JSONL lines since the previous call, resetting offset
   * cleanly on file rotation or truncation.
   */
  readNewEntries(): JsonlMetricDelta[] {
    if (this.allowedIoRoots !== undefined) {
      assertSafeIoPath(this.filePath, this.allowedIoRoots);
    }
    const opened = this.openVerifiedFile();
    if (opened === null) return [];
    const { fd, stat } = opened;

    try {
      const fileSize = Number(stat.size);
      // Reset offset and UTF-8 decoder on file rotation (inode change) or truncation
      if (
        (this.lastIno !== null && stat.ino !== this.lastIno) ||
        fileSize < this.byteOffset
      ) {
        this.byteOffset = 0;
        this.trailingPartial = "";
        this.discardingOversizedLine = false;
        this.decoder = new StringDecoder("utf8");
      }
      this.lastIno = stat.ino;
      if (fileSize <= this.byteOffset) return [];

      const maxToRead = Math.min(
        fileSize - this.byteOffset,
        MAX_DELTA_READ_BYTES,
      );
      const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, maxToRead));
      const entries: JsonlMetricDelta[] = [];
      const parseStats: ParseStats = { skippedCount: 0 };
      let remaining = maxToRead;
      while (remaining > 0) {
        const toRead = Math.min(buf.length, remaining);
        const bytesRead = readSync(fd, buf, 0, toRead, this.byteOffset);
        if (bytesRead <= 0) break;
        this.byteOffset += bytesRead;
        remaining -= bytesRead;
        this.consumeDecodedChunk(
          this.decoder.write(buf.subarray(0, bytesRead)),
          entries,
          parseStats,
        );
      }
      if (parseStats.skippedCount > 0) {
        logger.warn("Skipped malformed JSONL audit delta line(s)", {
          module: "SERVER",
          code: "JSONL_PARSE_ERROR",
          skippedCount: parseStats.skippedCount,
          error: parseStats.firstError,
        });
      }
      return entries;
    } finally {
      closeSync(fd);
    }
  }

  private consumeDecodedChunk(
    chunk: string,
    entries: JsonlMetricDelta[],
    parseStats: ParseStats,
  ): void {
    if (chunk === "") return;
    let start = 0;
    let nlIdx = chunk.indexOf("\n", start);
    while (nlIdx !== -1) {
      if (this.discardingOversizedLine) {
        this.discardingOversizedLine = false;
        this.trailingPartial = "";
        start = nlIdx + 1;
        nlIdx = chunk.indexOf("\n", start);
        continue;
      }
      const segment = chunk.slice(start, nlIdx);
      const line =
        this.trailingPartial.length > 0
          ? this.trailingPartial + segment
          : segment;
      this.trailingPartial = "";
      const parsed = parseJsonlDeltaLine(line, parseStats);
      if (parsed !== null) entries.push(parsed);
      start = nlIdx + 1;
      nlIdx = chunk.indexOf("\n", start);
    }
    if (start < chunk.length && !this.discardingOversizedLine) {
      const tail = this.trailingPartial + chunk.slice(start);
      if (tail.length <= MAX_LINE_CHARS) {
        this.trailingPartial = tail;
      } else {
        this.trailingPartial = "";
        this.discardingOversizedLine = true;
        parseStats.skippedCount++;
        parseStats.firstError ??= `Oversized JSONL line exceeded ${String(MAX_LINE_CHARS)} chars`;
      }
    }
  }
}
