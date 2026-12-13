/**
 * postgres-mcp — SystemDb Schema DDL & Row Mappers (`O2`, `O4`)
 */

import type { Database } from "better-sqlite3";
import type { AuditCategory, AuditEntry } from "../audit/types.js";
import {
  asNumber,
  asOptionalString,
  asString,
  isRecord,
} from "../utils/type-guards.js";
import type {
  PersistedResourceMetricRow,
  PersistedToolMetricRow,
} from "./types.js";

export const CURRENT_SYSTEM_DB_SCHEMA_VERSION = 1;

export const SYSTEM_DB_PRUNE_TARGETS: readonly {
  table: string;
  limit: number;
}[] = [
  { table: "audit_logs", limit: 100_000 },
  { table: "metrics_snapshots", limit: 10_000 },
  { table: "resource_metrics_snapshots", limit: 10_000 },
];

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

function safeParseJson(raw: string | undefined): unknown {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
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
  const backup = asOptionalString(row["backupPath"]);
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
    ...(isRecord(argsRaw) ? { args: argsRaw } : {}),
    ...(backup !== undefined ? { backup } : {}),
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

export function initializeSystemDbSchema(db: Database): void {
  const versionRaw: unknown = db.pragma("user_version", { simple: true });
  if (
    typeof versionRaw === "number" &&
    versionRaw >= CURRENT_SYSTEM_DB_SCHEMA_VERSION
  ) {
    return;
  }

  db.transaction(() => {
    db.exec(`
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
        tokenEstimate INTEGER,
        error TEXT,
        argsJson TEXT,
        backupPath TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_audit_logs_ts_id ON audit_logs(timestamp DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_logs_tool_ts_id ON audit_logs(tool, timestamp DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_logs_cat_ts_id ON audit_logs(category, timestamp DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_logs_succ_ts_id ON audit_logs(success, timestamp DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_logs_request_id ON audit_logs(requestId);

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
      );
      CREATE INDEX IF NOT EXISTS idx_metrics_snapshots_tool ON metrics_snapshots(tool, id DESC);

      CREATE TABLE IF NOT EXISTS resource_metrics_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        uri TEXT NOT NULL,
        reads INTEGER NOT NULL,
        read_bytes INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_resource_metrics_snapshots_uri ON resource_metrics_snapshots(uri, id DESC);
    `);
    db.pragma(`user_version = ${String(CURRENT_SYSTEM_DB_SCHEMA_VERSION)}`);
  }).immediate();
  db.pragma("optimize");
}
