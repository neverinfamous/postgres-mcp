/**
 * postgres-mcp — SystemDb Schema DDL & Row Mappers
 */

import type { Database } from "better-sqlite3";
import { constants as fsConstants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import type { AuditCategory, AuditEntry } from "../audit/types.js";
import { isEnoentError } from "../audit/backup-io.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import { logger } from "../utils/logger.js";
import {
  asNumber,
  asOptionalString,
  asString,
  exceedsJsonBracketDepth,
  isRecord,
} from "../utils/type-guards.js";
import type {
  PersistedCacheMetricRow,
  PersistedResourceMetricRow,
  PersistedToolMetricRow,
} from "./types.js";

export const CURRENT_SYSTEM_DB_SCHEMA_VERSION = 3;

export const SYSTEM_DB_PRUNE_TARGETS = [
  { table: "audit_logs", limit: 100_000 },
  { table: "metrics_snapshots", limit: 10_000 },
  { table: "resource_metrics_snapshots", limit: 10_000 },
  { table: "cache_metrics_snapshots", limit: 10_000 },
] as const;

function toAuditCategory(raw: string): AuditCategory {
  switch (raw) {
    case "read":
    case "write":
    case "admin":
    case "auth":
    case "error":
      return raw;
    default:
      return "write";
  }
}

export function escapeLikePattern(term: string): string {
  return term.replace(/[\\%_]/g, "\\$&");
}

const MAX_PERSISTED_JSON_CHARS = 65_536;
const MAX_PERSISTED_JSON_DEPTH = 64;

function safeParseJson(raw: string | undefined): unknown {
  if (
    !raw ||
    raw.length > MAX_PERSISTED_JSON_CHARS ||
    exceedsJsonBracketDepth(raw, MAX_PERSISTED_JSON_DEPTH)
  ) {
    return undefined;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    // Intentional best-effort fallback: skip malformed persisted JSON metadata instead of failing audit queries.
    return undefined;
  }
}

export function mapSqliteRowToAuditEntry(row: unknown): AuditEntry {
  if (!isRecord(row)) {
    throw new Error("Invalid audit row");
  }
  const scopesRaw = safeParseJson(asOptionalString(row["scopesJson"]));
  const argsRaw = safeParseJson(asOptionalString(row["argsJson"]));
  const scopes = Array.isArray(scopesRaw)
    ? scopesRaw.filter((s): s is string => typeof s === "string")
    : [];
  const caller = asOptionalString(row["caller"]);
  const error = asOptionalString(row["error"]);
  const errorCategory = asOptionalString(row["errorCategory"]);
  const backup = asOptionalString(row["backupPath"]);
  const inputTokens =
    typeof row["inputTokens"] === "number" ? row["inputTokens"] : undefined;
  const tokenEstimate =
    typeof row["tokenEstimate"] === "number" ? row["tokenEstimate"] : undefined;

  return {
    timestamp: asString(row["timestamp"]),
    requestId: asString(row["requestId"]),
    tool: asString(row["tool"]),
    ...(caller !== undefined ? { caller } : {}),
    category: toAuditCategory(asString(row["category"], "write")),
    scope: asString(row["scope"]),
    user: typeof row["user"] === "string" ? row["user"] : null,
    scopes,
    durationMs: asNumber(row["durationMs"]),
    success: row["success"] === 1,
    ...(error !== undefined ? { error } : {}),
    ...(errorCategory !== undefined ? { errorCategory } : {}),
    ...(isRecord(argsRaw) ? { args: argsRaw } : {}),
    ...(backup !== undefined ? { backup } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(tokenEstimate !== undefined ? { tokenEstimate } : {}),
  };
}

export function mapPersistedToolRows(
  rows: readonly unknown[],
): PersistedToolMetricRow[] {
  return rows.filter(isRecord).map((r) => ({
    tool: asString(r["tool"]),
    calls: asNumber(r["calls"]),
    errors: asNumber(r["errors"]),
    totalDurationMs: asNumber(r["total_duration_ms"]),
    p50: asNumber(r["p50"]),
    p95: asNumber(r["p95"]),
    p99: asNumber(r["p99"]),
    inputTokens: asNumber(r["input_tokens"]),
    outputTokens: asNumber(r["output_tokens"]),
    categoriesJson: asOptionalString(r["categories_json"]) ?? null,
  }));
}

export function mapPersistedResourceRows(
  rows: readonly unknown[],
): PersistedResourceMetricRow[] {
  return rows.filter(isRecord).map((r) => ({
    uri: asString(r["uri"]),
    reads: asNumber(r["reads"]),
    readBytes: asNumber(r["read_bytes"]),
  }));
}

export function mapPersistedCacheRow(
  row: unknown,
): PersistedCacheMetricRow | null {
  if (!isRecord(row)) return null;
  return {
    hits: asNumber(row["hits"]),
    misses: asNumber(row["misses"]),
    items: asNumber(row["items"]),
    evictions: asNumber(row["evictions"]),
  };
}

function ensureAuditLogsV2Columns(db: Database): void {
  const colsRaw: unknown = db.pragma("table_info(audit_logs)");
  const colNames = new Set<string>();
  if (Array.isArray(colsRaw)) {
    for (const c of colsRaw) {
      if (isRecord(c) && typeof c["name"] === "string") {
        colNames.add(c["name"]);
      }
    }
  }
  if (!colNames.has("inputTokens")) {
    db.exec("ALTER TABLE audit_logs ADD COLUMN inputTokens INTEGER");
  }
  if (!colNames.has("errorCategory")) {
    db.exec("ALTER TABLE audit_logs ADD COLUMN errorCategory TEXT");
  }
}

const SYSTEM_DB_SCHEMA_DDL = `
      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        requestId TEXT NOT NULL,
        tool TEXT NOT NULL,
        caller TEXT,
        category TEXT NOT NULL,
        scope TEXT NOT NULL,
        user TEXT,
        scopesJson TEXT,
        durationMs INTEGER NOT NULL,
        success INTEGER NOT NULL,
        inputTokens INTEGER,
        tokenEstimate INTEGER,
        error TEXT,
        errorCategory TEXT,
        argsJson TEXT,
        backupPath TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_audit_logs_ts_id ON audit_logs(timestamp DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_logs_tool_ts_id ON audit_logs(tool, timestamp DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_logs_cat_ts_id ON audit_logs(category, timestamp DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_logs_succ_ts_id ON audit_logs(success, timestamp DESC, id DESC);
      DROP INDEX IF EXISTS idx_audit_logs_request_id;
      CREATE INDEX IF NOT EXISTS idx_audit_logs_request_id_ts_id ON audit_logs(requestId, timestamp DESC, id DESC);

      CREATE TABLE IF NOT EXISTS metrics_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        tool TEXT NOT NULL,
        calls INTEGER NOT NULL,
        errors INTEGER NOT NULL,
        total_duration_ms REAL NOT NULL,
        p50 INTEGER NOT NULL,
        p95 INTEGER NOT NULL,
        p99 INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        categories_json TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_metrics_snapshots_tool ON metrics_snapshots(tool, id DESC);

      CREATE TABLE IF NOT EXISTS resource_metrics_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        uri TEXT NOT NULL,
        reads INTEGER NOT NULL,
        read_bytes INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_resource_metrics_snapshots_uri ON resource_metrics_snapshots(uri, id DESC);

      CREATE TABLE IF NOT EXISTS cache_metrics_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        hits INTEGER NOT NULL,
        misses INTEGER NOT NULL,
        items INTEGER NOT NULL,
        evictions INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS snapshot_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        max_audit_id INTEGER NOT NULL DEFAULT 0
      ) STRICT;
    `;

export function initializeSystemDbSchema(db: Database): void {
  const versionRaw: unknown = db.pragma("user_version", { simple: true });
  if (
    typeof versionRaw === "number" &&
    versionRaw >= CURRENT_SYSTEM_DB_SCHEMA_VERSION
  ) {
    return;
  }

  db.transaction(() => {
    db.exec(SYSTEM_DB_SCHEMA_DDL);
    ensureAuditLogsV2Columns(db);
    db.pragma(`user_version = ${String(CURRENT_SYSTEM_DB_SCHEMA_VERSION)}`);
  }).immediate();
  db.pragma("optimize");
}

/**
 * [BOUNDARY]: Checks only the leaf path (relying on `assertSafeIoPath` for ancestor/root containment).
 * [INVARIANT]: Intentionally permits `ENOENT` because dir/DB/WAL/SHM may not exist pre-open; rethrows all other `lstat` errors.
 */
export async function assertNotSymlink(filePath: string): Promise<void> {
  try {
    if ((await lstat(filePath)).isSymbolicLink()) {
      throw new Error(`Refusing to use symlinked SystemDb path: ${filePath}`);
    }
  } catch (err: unknown) {
    if (isEnoentError(err)) return;
    throw err;
  }
}

/** Pre-create POSIX SQLite file with O_NOFOLLOW and mode 0o600 to close the default-mode creation window before open. */
export async function preCreateDbFileNoFollow(filePath: string): Promise<void> {
  if (process.platform === "win32") return;
  const flags =
    fsConstants.O_CREAT |
    fsConstants.O_RDWR |
    (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);
  const preHandle = await open(filePath, flags, 0o600);
  await preHandle.close();
}

/** Tighten POSIX file mode via open fd + O_NOFOLLOW to avoid symlink-following chmod TOCTOU. Caller must skip on win32. */
export async function chmodFileNoFollow(filePath: string, mode: number): Promise<void> {
  try {
    const fh = await open(
      filePath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
    );
    try {
      if ((await fh.stat()).isFile()) {
        await fh.chmod(mode);
      }
    } finally {
      await fh.close();
    }
  } catch (err: unknown) {
    const code =
      typeof err === "object" &&
      err !== null &&
      "code" in err &&
      typeof err.code === "string"
        ? err.code
        : undefined;
    if (code === "ELOOP" || code === "ENOTDIR") {
      throw err;
    }
    if (!isEnoentError(err)) {
      logger.warn("SystemDb chmod skipped", {
        error: sanitizeLogText(err instanceof Error ? err.message : String(err)),
      });
    }
  }
}

/** Tighten POSIX SystemDb parent directory permissions to 0700 via O_DIRECTORY | O_NOFOLLOW. */
export async function ensurePrivateDirMode(dirPath: string): Promise<void> {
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
      await fh.chmod(0o700);
    } finally {
      await fh.close();
    }
  } catch (err: unknown) {
    const code =
      typeof err === "object" &&
      err !== null &&
      "code" in err &&
      typeof err.code === "string"
        ? err.code
        : undefined;
    if (code === "ELOOP" || code === "ENOTDIR") {
      throw err;
    }
    if (code !== "ENOSYS" && code !== "EINVAL") {
      logger.warn("Failed to tighten SystemDb directory permissions to 0700", {
        module: "SERVER",
        code: code ?? "CHMOD_ERROR",
        error: sanitizeLogText(
          err instanceof Error ? err.message : String(err),
        ),
      });
    }
  }
}
