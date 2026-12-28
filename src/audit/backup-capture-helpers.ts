/**
 * postgres-mcp — Audit Backup Capture Pure Helpers
 *
 * [BOUNDARY]: Snapshot metadata parsing, SQL value/sequence formatting, and identifier
 * splitting helpers.
 */

import type { SnapshotContent, SnapshotMetadata } from "./types.js";
import {
  asNumber,
  asOptionalString,
  asString,
  isRecord,
} from "../utils/type-guards.js";
import { quoteCatalogIdentifier } from "../utils/identifiers.js";
import { tokenizePgSql } from "../utils/pg-sql-lexer.js";

/** Tools that trigger pre-mutation snapshots, mapped to target/schema argument keys. */
export const SNAPSHOT_TOOL_ARGS: Record<
  string,
  { targetKey: string; schemaKey?: string }
> = {
  pg_drop_table: { targetKey: "table", schemaKey: "schema" },
  pg_drop_index: { targetKey: "index", schemaKey: "schema" },
  pg_truncate: { targetKey: "table", schemaKey: "schema" },
  pg_vacuum: { targetKey: "table", schemaKey: "schema" },
  pg_reindex: { targetKey: "table", schemaKey: "schema" },
  pg_cluster: { targetKey: "table", schemaKey: "schema" },
  pg_drop_schema: { targetKey: "schema" },
  pg_drop_view: { targetKey: "view", schemaKey: "schema" },
  pg_drop_sequence: { targetKey: "sequence", schemaKey: "schema" },
  pg_detach_partition: { targetKey: "partition", schemaKey: "schema" },
  pg_migration_apply: { targetKey: "sql" },
  pg_migration_rollback: { targetKey: "id" },
  pg_disable_versioning: { targetKey: "table", schemaKey: "schema" },
};

/** Parse and validate a deserialized JSON snapshot object without unsafe assertions. */
export function parseSnapshotContent(raw: unknown): SnapshotContent | null {
  if (!isRecord(raw) || !isRecord(raw["metadata"])) return null;
  const meta = raw["metadata"];
  const metadata: SnapshotMetadata = {
    timestamp: asString(meta["timestamp"]),
    tool: asString(meta["tool"]),
    target: asString(meta["target"]),
    schema: asString(meta["schema"]),
    type: meta["type"] === "ddl+data" ? "ddl+data" : "ddl",
    requestId: asString(meta["requestId"]),
    sizeBytes: asNumber(meta["sizeBytes"]),
  };
  if (typeof meta["filename"] === "string") metadata.filename = meta["filename"];
  if (typeof meta["rowCount"] === "number") metadata.rowCount = meta["rowCount"];
  if (typeof meta["totalSizeBytes"] === "number") {
    metadata.totalSizeBytes = meta["totalSizeBytes"];
  }
  if (typeof meta["dataSkipped"] === "boolean") {
    metadata.dataSkipped = meta["dataSkipped"];
  }
  if (typeof meta["dataSkippedReason"] === "string") {
    metadata.dataSkippedReason = meta["dataSkippedReason"];
  }
  return {
    metadata,
    ddl: asString(raw["ddl"]),
    data: asOptionalString(raw["data"]),
  };
}

export const MAX_SAMPLE_ROWS = 100;

/** Default max data size for snapshot data capture (50 MB) */
export const DEFAULT_MAX_DATA_SIZE_BYTES = 50 * 1024 * 1024;

function formatSequenceRefFromDefault(
  defaultValue: string,
  schemaName: string,
): string | null {
  let tokens;
  try {
    tokens = tokenizePgSql(defaultValue);
  } catch {
    // Unlexable column DEFAULT expressions should not abort snapshot DDL capture.
    return null;
  }
  for (let i = 0; i + 2 < tokens.length; i++) {
    const fn = tokens[i];
    const lp = tokens[i + 1];
    const arg = tokens[i + 2];
    if (
      fn?.kind !== "word" ||
      fn.lower !== "nextval" ||
      lp?.kind !== "lparen" ||
      arg?.kind !== "string"
    ) {
      continue;
    }
    let refTokens;
    try {
      refTokens = tokenizePgSql(arg.raw);
    } catch {
      continue;
    }
    const t0 = refTokens[0];
    const t1 = refTokens[1];
    const t2 = refTokens[2];
    if (refTokens.length === 1 && (t0?.kind === "word" || t0?.kind === "ident")) {
      const seqName = t0.kind === "ident" ? t0.raw : t0.lower;
      return `CREATE SEQUENCE IF NOT EXISTS ${quoteCatalogIdentifier(schemaName)}.${quoteCatalogIdentifier(seqName)};\n`;
    }
    if (
      refTokens.length === 3 &&
      (t0?.kind === "word" || t0?.kind === "ident") &&
      t1?.kind === "dot" &&
      (t2?.kind === "word" || t2?.kind === "ident")
    ) {
      const seqSchema = t0.kind === "ident" ? t0.raw : t0.lower;
      const seqName = t2.kind === "ident" ? t2.raw : t2.lower;
      return `CREATE SEQUENCE IF NOT EXISTS ${quoteCatalogIdentifier(seqSchema)}.${quoteCatalogIdentifier(seqName)};\n`;
    }
    return null;
  }
  return null;
}

const NEXTVAL_PREFILTER_RE = /\bnextval\b/i;

export function extractSequenceFallbackDdls(
  columns: {
    name: string;
    type: string;
    nullable: boolean;
    defaultValue?: unknown;
  }[],
  schemaName: string,
): string {
  let ddls = "";
  for (const col of columns) {
    if (
      typeof col.defaultValue === "string" &&
      NEXTVAL_PREFILTER_RE.test(col.defaultValue)
    ) {
      const ddl = formatSequenceRefFromDefault(col.defaultValue, schemaName);
      if (ddl !== null) ddls += ddl;
    }
  }
  return ddls;
}

export function formatSqlValue(v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "string") return `'${v.replace(/'/g, "''")}'`;
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "NULL";
  if (typeof v === "bigint") return String(v);
  if (typeof v === "boolean") return String(v);
  if (v instanceof Date) {
    return Number.isFinite(v.getTime())
      ? `'${v.toISOString().replace(/'/g, "''")}'`
      : "NULL";
  }
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) {
    const hex = Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString(
      "hex",
    );
    return `'\\x${hex}'::bytea`;
  }
  return `'${JSON.stringify(v).replace(/'/g, "''")}'`;
}

/**
 * Resolve the snapshot target identifier for destructive/migration tool args.
 */
export function resolveSnapshotTarget(
  toolName: string,
  args: Record<string, unknown>,
  targetKey: string,
): string {
  const rawTarget = args[targetKey];
  if (typeof rawTarget === "string" && rawTarget.length > 0) {
    return rawTarget;
  }
  if (toolName === "pg_migration_rollback") {
    if (typeof rawTarget === "number" && Number.isFinite(rawTarget)) {
      return String(rawTarget);
    }
    if (typeof args["version"] === "string" && args["version"].length > 0) {
      return args["version"];
    }
  }
  return "unknown";
}

/**
 * Split a `schema.table` identifier respecting double-quoted segments and `""` escapes.
 * Returns `null` when the input is unqualified or malformed (multiple dots / empty segment).
 */
export function splitBalancedSchemaTable(
  raw: string,
): { schema: string; table: string } | null {
  const trimmed = raw.trim();
  let inQuotes = false;
  let dotIdx = -1;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '"') {
      if (inQuotes && trimmed[i + 1] === '"') {
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "." && !inQuotes) {
      if (dotIdx !== -1) return null;
      dotIdx = i;
    }
  }
  if (inQuotes || dotIdx <= 0 || dotIdx >= trimmed.length - 1) return null;
  const unquote = (part: string): string => {
    const p = part.trim();
    if (p.length >= 2 && p.startsWith('"') && p.endsWith('"')) {
      return p.slice(1, -1).replace(/""/g, '"');
    }
    return p;
  };
  const schema = unquote(trimmed.slice(0, dotIdx));
  const table = unquote(trimmed.slice(dotIdx + 1));
  return schema !== "" && table !== "" ? { schema, table } : null;
}
