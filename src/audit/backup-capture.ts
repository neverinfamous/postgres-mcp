/**
 * postgres-mcp — Audit Backup Capture Helpers
 *
 * [BOUNDARY]: DDL, volume metadata, and sample-data capture helpers used by BackupManager.
 */

import type {
  SnapshotContent,
  SnapshotMetadata,
  SnapshotQueryAdapter,
} from "./types.js";
import {
  asNullableNumber,
  asNumber,
  asOptionalString,
  asString,
  isRecord,
} from "../utils/type-guards.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import {
  quoteCatalogIdentifier,
  sanitizeTableName,
  validateIdentifier,
} from "../utils/identifiers.js";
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
  const tokens = tokenizePgSql(defaultValue);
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
    const refTokens = tokenizePgSql(arg.raw);
    const t0 = refTokens[0];
    const t1 = refTokens[1];
    const t2 = refTokens[2];
    if (refTokens.length === 1 && (t0?.kind === "word" || t0?.kind === "ident")) {
      return `CREATE SEQUENCE IF NOT EXISTS ${quoteCatalogIdentifier(schemaName)}.${quoteCatalogIdentifier(t0.raw)};\n`;
    }
    if (
      refTokens.length === 3 &&
      (t0?.kind === "word" || t0?.kind === "ident") &&
      t1?.kind === "dot" &&
      (t2?.kind === "word" || t2?.kind === "ident")
    ) {
      return `CREATE SEQUENCE IF NOT EXISTS ${quoteCatalogIdentifier(t0.raw)}.${quoteCatalogIdentifier(t2.raw)};\n`;
    }
    return null;
  }
  return null;
}

function extractSequenceFallbackDdls(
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
      col.defaultValue.includes("nextval(")
    ) {
      const ddl = formatSequenceRefFromDefault(col.defaultValue, schemaName);
      if (ddl !== null) ddls += ddl;
    }
  }
  return ddls;
}

/**
 * Build a CREATE TABLE DDL string from the adapter's table description.
 */
export async function buildTableDdl(
  tableName: string,
  schemaName: string,
  adapter: SnapshotQueryAdapter,
): Promise<string> {
  validateIdentifier(schemaName);
  validateIdentifier(tableName);
  const qualifiedTable = sanitizeTableName(tableName, schemaName);
  const quotedSchema = quoteCatalogIdentifier(schemaName);

  const seqPromise = adapter
    .executeQuery(
      `SELECT s.relname as seq_name
       FROM pg_class s
       JOIN pg_depend d ON d.objid = s.oid AND d.classid = 'pg_class'::regclass
       JOIN pg_class t ON d.refobjid = t.oid AND d.refclassid = 'pg_class'::regclass
       JOIN pg_namespace n ON t.relnamespace = n.oid
       WHERE s.relkind = 'S' AND d.deptype IN ('a', 'i') AND s.relnamespace = n.oid AND t.relname = $1 AND n.nspname = $2`,
      [tableName, schemaName],
    )
    .then((seqResult) => {
      const ownedSeqs =
        seqResult.rows?.map((r) => String(r["seq_name"])) ?? [];
      let ddls = "";
      for (const seq of ownedSeqs) {
        ddls += `CREATE SEQUENCE IF NOT EXISTS ${quotedSchema}.${quoteCatalogIdentifier(seq)};\n`;
      }
      return ddls;
    })
    .catch((seqErr: unknown) => {
      const msg = seqErr instanceof Error ? seqErr.message : String(seqErr);
      process.stderr.write(
        `[AUDIT-BACKUP] Sequence query failed for ${sanitizeLogText(tableName)}: ${sanitizeLogText(msg)}\n`,
      );
      return "";
    });

  const [initialSequenceDdls, tableInfo] = await Promise.all([
    seqPromise,
    adapter.describeTable(tableName, schemaName),
  ]);
  let sequenceDdls = initialSequenceDdls;
  const columns = tableInfo.columns ?? [];

  if (!sequenceDdls) {
    sequenceDdls = extractSequenceFallbackDdls(columns, schemaName);
  }

  const ddlLines = columns.map((col) => {
    let line = `    ${quoteCatalogIdentifier(col.name)} ${col.type}`;
    if (col.defaultValue !== undefined && col.defaultValue !== null) {
      const defVal =
        typeof col.defaultValue === "string"
          ? col.defaultValue
          : JSON.stringify(col.defaultValue);
      line += ` DEFAULT ${defVal}`;
    }
    if (!col.nullable) line += " NOT NULL";
    return line;
  });

  const primaryKey = tableInfo.primaryKey;
  if (primaryKey && primaryKey.length > 0) {
    ddlLines.push(
      `    PRIMARY KEY (${primaryKey.map((k) => quoteCatalogIdentifier(k)).join(", ")})`,
    );
  }

  return `${sequenceDdls}CREATE TABLE ${qualifiedTable} (\n${ddlLines.join(",\n")}\n);`;
}

/**
 * Capture row count and total size bytes from pg_class catalog.
 */
export async function captureVolumeMetadata(
  tableName: string,
  schemaName: string,
  adapter: SnapshotQueryAdapter,
): Promise<{ rowCount?: number; totalSizeBytes?: number }> {
  try {
    validateIdentifier(schemaName);
    validateIdentifier(tableName);
    const qualifiedTable = sanitizeTableName(tableName, schemaName);
    const sizeResult = await adapter.executeQuery(
      `SELECT reltuples::bigint AS row_count,
              pg_table_size(c.oid)::bigint AS total_size_bytes
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relname = $1 AND n.nspname = $2`,
      [tableName, schemaName],
    );
    const sizeRow: unknown = sizeResult.rows?.[0];
    if (!isRecord(sizeRow)) return {};

    let rowCount =
      sizeRow["row_count"] !== undefined
        ? (asNullableNumber(sizeRow["row_count"]) ?? undefined)
        : undefined;

    if (rowCount === -1) {
      try {
        const countResult = await adapter.executeQuery(
          `SELECT COUNT(*) as _c FROM ${qualifiedTable}`,
        );
        const cVal = countResult.rows?.[0]?.["_c"];
        rowCount = asNullableNumber(cVal) ?? -1;
      } catch (error: unknown) {
        // Count fallback is best-effort; log redacted diagnostic to stderr.
        const msg = error instanceof Error ? error.message : String(error);
        process.stderr.write(`[audit] backup count fallback failed for ${qualifiedTable}: ${sanitizeLogText(msg)}\n`);
      }
    }

    const totalSizeBytes =
      sizeRow["total_size_bytes"] !== undefined
        ? (asNullableNumber(sizeRow["total_size_bytes"]) ?? undefined)
        : undefined;

    return {
      ...(rowCount !== undefined && { rowCount }),
      ...(totalSizeBytes !== undefined && { totalSizeBytes }),
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `[AUDIT-BACKUP] Volume metadata query failed for ${sanitizeLogText(tableName)}: ${sanitizeLogText(msg)}\n`,
    );
    return {};
  }
}

function formatSqlValue(v: unknown): string {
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
  return `'${JSON.stringify(v).replace(/'/g, "''")}'`;
}

/** Capture up to MAX_SAMPLE_ROWS (100) rows as INSERT statements, subject to size bounds. */
export async function captureTableData(
  tableName: string,
  schemaName: string,
  totalSizeBytes: number | undefined,
  includeData: boolean,
  maxDataSizeBytes: number,
  adapter: SnapshotQueryAdapter,
): Promise<{
  data?: string;
  dataSkipped: boolean;
  dataSkippedReason?: string;
}> {
  if (!includeData) {
    return { dataSkipped: false };
  }

  const maxDataSize =
    Number.isFinite(maxDataSizeBytes) && maxDataSizeBytes > 0
      ? maxDataSizeBytes
      : DEFAULT_MAX_DATA_SIZE_BYTES;
  if (totalSizeBytes !== undefined && totalSizeBytes > maxDataSize) {
    const sizeMB = Math.round(totalSizeBytes / (1024 * 1024));
    const thresholdMB = Math.round(maxDataSize / (1024 * 1024));
    return {
      dataSkipped: true,
      dataSkippedReason: `Table size ~${String(sizeMB)}MB exceeds ${String(thresholdMB)}MB threshold`,
    };
  }

  try {
    validateIdentifier(schemaName);
    validateIdentifier(tableName);
    const qualifiedTable = sanitizeTableName(tableName, schemaName);
    const result = await adapter.executeQuery(
      `SELECT * FROM ${qualifiedTable} LIMIT ${String(MAX_SAMPLE_ROWS)}`,
    );
    const firstRow = result.rows?.[0];
    if (result.rows && firstRow) {
      const effectiveMaxBytes = Math.min(
        maxDataSize,
        DEFAULT_MAX_DATA_SIZE_BYTES,
      );
      const cols = Object.keys(firstRow)
        .map((c) => quoteCatalogIdentifier(c))
        .join(", ");
      const statements: string[] = [];
      let totalBytes = 0;
      for (const row of result.rows) {
        const vals = Object.values(row).map(formatSqlValue).join(", ");
        const stmt = `INSERT INTO ${qualifiedTable} (${cols}) VALUES (${vals});`;
        totalBytes +=
          Buffer.byteLength(stmt, "utf8") + (statements.length > 0 ? 1 : 0);
        if (totalBytes > effectiveMaxBytes) {
          const thresholdMB = Math.round(effectiveMaxBytes / (1024 * 1024));
          return {
            dataSkipped: true,
            dataSkippedReason: `Captured INSERT payload exceeds ${String(thresholdMB)}MB threshold`,
          };
        }
        statements.push(stmt);
      }
      return { data: statements.join("\n"), dataSkipped: false };
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `[AUDIT-BACKUP] Data capture query failed for ${sanitizeLogText(tableName)}: ${sanitizeLogText(msg)}\n`,
    );
    return {
      dataSkipped: true,
      dataSkippedReason: "Data capture query failed",
    };
  }

  return { dataSkipped: false };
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
 * Enumerate tables and views in a schema to build a pre-drop DDL summary.
 */
export async function buildSchemaDropDdl(
  schema: string,
  adapter: SnapshotQueryAdapter,
): Promise<string> {
  const safeSchema = sanitizeLogText(schema);
  let ddl = `-- Pre-drop snapshot of schema "${safeSchema}"\n`;
  try {
    const [tables, views] = await Promise.all([
      adapter.executeQuery(
        `SELECT tablename FROM pg_tables WHERE schemaname = $1`,
        [schema],
      ),
      adapter.executeQuery(
        `SELECT viewname FROM pg_views WHERE schemaname = $1`,
        [schema],
      ),
    ]);
    if (tables.rows) {
      ddl += `-- Tables: ${tables.rows.map((r) => sanitizeLogText(String(r["tablename"]))).join(", ")}\n`;
    }
    if (views.rows) {
      ddl += `-- Views: ${views.rows.map((r) => sanitizeLogText(String(r["viewname"]))).join(", ")}\n`;
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `[AUDIT-BACKUP] Failed to enumerate schema objects for ${safeSchema}: ${sanitizeLogText(msg)}\n`,
    );
    ddl += "-- Could not enumerate schema objects\n";
  }
  return ddl;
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
