/**
 * postgres-mcp — Audit Backup Capture Helpers
 *
 * [BOUNDARY]: DDL, volume metadata, and sample-data capture helpers used by BackupManager.
 * Pure parsing, SQL value/sequence formatting, and identifier helpers live in
 * `backup-capture-helpers.ts`; parsing, target-resolution, and constant exports
 * are re-exported here for callers, while formatting helpers stay internal.
 */

import type { SnapshotQueryAdapter } from "./types.js";
import { asNullableNumber, isRecord } from "../utils/type-guards.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import {
  quoteCatalogIdentifier,
  sanitizeTableName,
  validateIdentifier,
} from "../utils/identifiers.js";
import {
  DEFAULT_MAX_DATA_SIZE_BYTES,
  MAX_SAMPLE_ROWS,
  extractSequenceFallbackDdls,
  formatSqlValue,
} from "./backup-capture-helpers.js";

export {
  DEFAULT_MAX_DATA_SIZE_BYTES,
  MAX_SAMPLE_ROWS,
  SNAPSHOT_TOOL_ARGS,
  parseSnapshotContent,
  resolveSnapshotTarget,
  splitBalancedSchemaTable,
} from "./backup-capture-helpers.js";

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
        process.stderr.write(`[audit] backup count fallback failed for ${sanitizeLogText(qualifiedTable)}: ${sanitizeLogText(msg)}\n`);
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
      // [BOUNDARY]: Clamp INSERT serialization to DEFAULT_MAX_DATA_SIZE_BYTES (50 MiB) so snapshots stay under MAX_SNAPSHOT_DECOMPRESS_BYTES (52 MiB) in backup-io.ts.
      const effectiveMaxBytes = Math.min(
        maxDataSize,
        DEFAULT_MAX_DATA_SIZE_BYTES,
      );
      const colKeys = Object.keys(firstRow);
      const cols = colKeys.map((c) => quoteCatalogIdentifier(c)).join(", ");
      const statements: string[] = [];
      let totalBytes = 0;
      for (const row of result.rows) {
        const vals = colKeys
          .map((k) => formatSqlValue(Object.hasOwn(row, k) ? row[k] : undefined))
          .join(", ");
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
