/**
 * PostgreSQL Backup Tools - Dump Helpers
 *
 * Handles sequence/view/partition DDL generation, row INSERT formatting, and target validation.
 * [INVARIANT]: Preserves exported row literals in INSERT dumps while redacting SQL literals in view/column DDL.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import { ValidationError, type RequestContext } from "../../../../types/index.js";
import { logger } from "../../../../utils/logger.js";
import {
  fenceUntrustedContent,
  redactInlineSecrets,
  redactPgSqlLiterals,
  sanitizeLogText,
  stripUnsafeControlChars,
} from "../../../../utils/log-sanitizer.js";
import {
  sanitizeIdentifier,
  sanitizeTableName,
  validateIdentifier,
} from "../../../../utils/identifiers.js";
import {
  sendProgress,
  buildProgressContext,
} from "../../../../utils/progress-utils.js";

export const MAX_DUMP_DATA_LIMIT = 10_000;
export const MAX_INSERT_STATEMENTS_BYTES = 100 * 1024;
export const MAX_DUMP_DDL_CHARS = 100 * 1024;

export function parseDumpTarget(
  table: string,
  schema: string | undefined,
): { schemaName: string; tableName: string } {
  if (schema?.trim() === "") {
    throw new ValidationError("Schema identifier cannot be blank");
  }
  if (table.includes(".")) {
    const parts = table.split(".");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new ValidationError(
        `Invalid table identifier "${table}": expected "table" or "schema.table"`,
      );
    }
    if (schema !== undefined && schema !== parts[0]) {
      throw new ValidationError(
        `Conflicting schema "${schema}" and qualified table "${table}"`,
      );
    }
    return { schemaName: parts[0], tableName: parts[1] };
  }
  return { schemaName: schema ?? "public", tableName: table };
}

const SIGNED_INT_RE = /^-?\d+$/;

function asNumericString(val: unknown): string | null {
  if (typeof val === "number") {
    return Number.isFinite(val) ? String(val) : null;
  }
  if (typeof val === "bigint") {
    return String(val);
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    return SIGNED_INT_RE.test(trimmed) ? trimmed : null;
  }
  return null;
}

export async function dumpSequenceDdl(
  adapter: PostgresAdapter,
  schemaName: string,
  tableName: string,
  includeData: boolean | undefined,
): Promise<Record<string, unknown>> {
  const warning =
    includeData === true
      ? {
          warning:
            "includeData is ignored for sequences - sequences have no row data to export",
        }
      : {};
  try {
    const seqInfo = await adapter.executeQuery(
      `SELECT s.seqstart as start_value, s.seqincrement as increment_by,
              s.seqmin as min_value, s.seqmax as max_value, s.seqcycle as cycle
       FROM pg_sequence s
       JOIN pg_class c ON s.seqrelid = c.oid
       JOIN pg_namespace n ON c.relnamespace = n.oid
       WHERE n.nspname = $1 AND c.relname = $2`,
      [schemaName, tableName],
    );
    const seq = seqInfo.rows?.[0];
    if (seq !== undefined) {
      const startVal = asNumericString(seq["start_value"]);
      const incrVal = asNumericString(seq["increment_by"]);
      const minVal = asNumericString(seq["min_value"]);
      const maxVal = asNumericString(seq["max_value"]);

      const parts = [
        startVal !== null ? ` START ${startVal}` : "",
        incrVal !== null && incrVal !== "1" ? ` INCREMENT ${incrVal}` : "",
        minVal !== null ? ` MINVALUE ${minVal}` : "",
        maxVal !== null ? ` MAXVALUE ${maxVal}` : "",
        seq["cycle"] === true ? " CYCLE" : "",
      ].join("");

      return {
        success: true,
        ddl: fenceUntrustedContent(
          sanitizeLogText(
            `CREATE SEQUENCE ${sanitizeTableName(tableName, schemaName)}${parts};`,
          ),
          MAX_DUMP_DDL_CHARS,
        ),
        type: "sequence",
        note: "Use pg_list_sequences to see all sequences.",
        ...warning,
      };
    }
  } catch (err: unknown) {
    logger.warn("Failed to query sequence metadata for pg_dump_table", {
      module: "ADAPTER" as const,
      schema: sanitizeLogText(schemaName),
      table: sanitizeLogText(tableName),
      error: sanitizeLogText(err instanceof Error ? err.message : String(err)),
    });
  }
  return {
    success: true,
    partial: true,
    warning:
      includeData === true
        ? "Sequence metadata query failed; returned stub DDL is incomplete. includeData is ignored for sequences - sequences have no row data to export."
        : "Sequence metadata query failed; returned stub DDL is incomplete.",
    ddl: fenceUntrustedContent(
      sanitizeLogText(
        `CREATE SEQUENCE ${sanitizeTableName(tableName, schemaName)};`,
      ),
      MAX_DUMP_DDL_CHARS,
    ),
    type: "sequence",
    note: "Basic CREATE SEQUENCE. Use pg_list_sequences for details.",
  };
}

export async function dumpViewDdl(
  adapter: PostgresAdapter,
  schemaName: string,
  tableName: string,
  relkind: "v" | "m",
): Promise<Record<string, unknown>> {
  const createType = relkind === "m" ? "MATERIALIZED VIEW" : "VIEW";
  const type = relkind === "m" ? "materialized_view" : "view";
  try {
    const viewDefSql =
      relkind === "m"
        ? `SELECT definition FROM pg_matviews WHERE schemaname = $1 AND matviewname = $2`
        : `SELECT definition FROM pg_views WHERE schemaname = $1 AND viewname = $2`;
    const viewDefResult = await adapter.executeQuery(viewDefSql, [
      schemaName,
      tableName,
    ]);
    const definition = viewDefResult.rows?.[0]?.["definition"];
    if (typeof definition === "string") {
      // [INVARIANT]: Redact SQL literals -> inline secrets -> control chars (preserving newlines) with margin prior to slicing/fencing.
      const sanitizedDef = stripUnsafeControlChars(
        redactInlineSecrets(
          redactPgSqlLiterals(definition.trim().slice(0, MAX_DUMP_DDL_CHARS + 512)),
        ),
        true,
      ).slice(0, MAX_DUMP_DDL_CHARS);
      return {
        success: true,
        ddl: fenceUntrustedContent(
          `CREATE ${createType} ${sanitizeTableName(tableName, schemaName)} AS\n${sanitizedDef}`,
          MAX_DUMP_DDL_CHARS,
        ),
        type,
        note: "Use pg_list_views to see all views.",
      };
    }
  } catch (err: unknown) {
    logger.warn("Failed to retrieve view definition for pg_dump_table", {
      module: "ADAPTER" as const,
      schema: sanitizeLogText(schemaName),
      table: sanitizeLogText(tableName),
      error: sanitizeLogText(err instanceof Error ? err.message : String(err)),
    });
  }
  return {
    success: true,
    partial: true,
    warning: "View definition query failed; returned stub DDL is incomplete.",
    ddl: fenceUntrustedContent(
      stripUnsafeControlChars(
        redactInlineSecrets(
          `-- Unable to retrieve ${createType.toLowerCase()} definition\nCREATE ${createType} ${sanitizeTableName(tableName, schemaName)} AS SELECT ...;`,
        ),
        true,
      ),
      MAX_DUMP_DDL_CHARS,
    ),
    type,
    note: "View definition could not be retrieved. Use pg_list_views for details.",
  };
}

function parsePartitionColumns(columns: unknown): string {
  if (Array.isArray(columns)) {
    return columns.map((c) => sanitizeIdentifier(String(c))).join(", ");
  }
  if (typeof columns === "string") {
    return columns
      .replace(/^\{/, "")
      .replace(/\}$/, "")
      .split(",")
      .filter((c) => c.length > 0)
      .map((c) => sanitizeIdentifier(c.trim()))
      .join(", ");
  }
  return "";
}

export async function fetchPartitionClause(
  adapter: PostgresAdapter,
  schemaName: string,
  tableName: string,
): Promise<{ clause: string; failed: boolean }> {
  try {
    const partInfo = await adapter.executeQuery(
      `SELECT pt.partstrat,
              array_agg(a.attname ORDER BY partattrs.ord) as partition_columns
       FROM pg_partitioned_table pt
       JOIN pg_class c ON pt.partrelid = c.oid
       JOIN pg_namespace n ON c.relnamespace = n.oid
       CROSS JOIN LATERAL unnest(pt.partattrs) WITH ORDINALITY AS partattrs(attnum, ord)
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = partattrs.attnum
       WHERE n.nspname = $1 AND c.relname = $2
       GROUP BY pt.partstrat`,
      [schemaName, tableName],
    );
    const partRow = partInfo.rows?.[0];
    if (!partRow) return { clause: "", failed: false };

    const strategyMap: Record<string, string> = {
      r: "RANGE",
      l: "LIST",
      h: "HASH",
    };
    const strategy = partRow["partstrat"];
    const strategyKeyword =
      typeof strategy === "string"
        ? (strategyMap[strategy] ?? "RANGE")
        : "RANGE";
    const columnList = parsePartitionColumns(partRow["partition_columns"]);
    return {
      clause:
        columnList !== ""
          ? ` PARTITION BY ${strategyKeyword} (${columnList})`
          : "",
      failed: false,
    };
  } catch (err: unknown) {
    logger.warn("Failed to retrieve partition clause for pg_dump_table", {
      module: "ADAPTER" as const,
      schema: sanitizeLogText(schemaName),
      table: sanitizeLogText(tableName),
      error: sanitizeLogText(err instanceof Error ? err.message : String(err)),
    });
    return { clause: "", failed: true };
  }
}

export function formatDefaultValue(defaultValue: unknown): string {
  if (typeof defaultValue === "object") {
    return JSON.stringify(defaultValue);
  }
  if (
    typeof defaultValue === "string" ||
    typeof defaultValue === "number" ||
    typeof defaultValue === "boolean" ||
    typeof defaultValue === "bigint"
  ) {
    return String(defaultValue);
  }
  if (typeof defaultValue === "symbol") {
    return defaultValue.toString();
  }
  return "undefined";
}

function formatInsertValue(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return "NULL";
    const pgTimestamp = value.toISOString().replace("T", " ");
    return `'${pgTimestamp}'`;
  }
  if (typeof value === "string") {
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/.test(value)) {
      const pgTimestamp = value.replace("T", " ");
      return `'${pgTimestamp.replace(/'/g, "''")}'`;
    }
    return `'${value.replace(/'/g, "''")}'`;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "NULL";
  }
  if (typeof value === "boolean") {
    return String(value);
  }
  if (typeof value === "bigint") {
    return String(value);
  }
  if (Buffer.isBuffer(value)) {
    return `'\\x${value.toString("hex")}'::bytea`;
  }
  if (ArrayBuffer.isView(value)) {
    const view = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    return `'\\x${view.toString("hex")}'::bytea`;
  }
  return `'${JSON.stringify(value).replace(/'/g, "''")}'::jsonb`;
}

function buildInsertStatements(
  rows: Record<string, unknown>[],
  tableName: string,
  schemaName: string,
  fenceNonce?: string,
): { sql: string; truncated: boolean } | undefined {
  const firstRow = rows[0];
  if (firstRow === undefined) return undefined;
  const cols = Object.keys(firstRow)
    .map((c) => sanitizeIdentifier(c))
    .join(", ");
  const qualified = sanitizeTableName(tableName, schemaName);
  const lines: string[] = [];
  let totalBytes = 0;
  let truncated = false;
  for (const row of rows) {
    const vals = Object.entries(row)
      .map(([, value]) => formatInsertValue(value))
      .join(", ");
    const stmt = `INSERT INTO ${qualified} (${cols}) VALUES (${vals});`;
    const stmtBytes = Buffer.byteLength(stmt, "utf8") + (lines.length > 0 ? 1 : 0);
    if (totalBytes + stmtBytes > MAX_INSERT_STATEMENTS_BYTES) {
      truncated = true;
      break;
    }
    lines.push(stmt);
    totalBytes += stmtBytes;
  }
  const suffix = truncated ? "\n-- Truncated: output exceeded 100 KB byte cap" : "";
  return {
    sql: fenceUntrustedContent(
      stripUnsafeControlChars(
        redactInlineSecrets(lines.join("\n") + suffix),
        true,
      ),
      undefined,
      fenceNonce,
    ),
    truncated,
  };
}

export async function appendTableData(
  adapter: PostgresAdapter,
  context: RequestContext,
  schemaName: string,
  tableName: string,
  limit: number | undefined,
  fenceNonce?: string,
): Promise<{ sql: string; truncated: boolean } | undefined> {
  if (
    limit !== undefined &&
    (!Number.isSafeInteger(limit) || limit < 0 || limit > MAX_DUMP_DATA_LIMIT)
  ) {
    throw new Error(
      `Validation error: limit must be a safe integer between 0 and ${String(MAX_DUMP_DATA_LIMIT)}`,
    );
  }
  const effectiveLimit = limit === 0 ? MAX_DUMP_DATA_LIMIT : (limit ?? 500);
  const limitClause = ` LIMIT ${String(effectiveLimit)}`;
  const progress = buildProgressContext(context);
  await sendProgress(progress, 1, 3, "Fetching table data...");

  const dataResult = await adapter.executeQuery(
    `SELECT * FROM ${sanitizeTableName(tableName, schemaName)}${limitClause}`,
  );
  let inserts: { sql: string; truncated: boolean } | undefined;
  if (dataResult.rows !== undefined && dataResult.rows.length > 0) {
    await sendProgress(
      progress,
      2,
      3,
      `Processing ${String(dataResult.rows.length)} rows...`,
    );
    // [INVARIANT]: Intentionally omit redactPgSqlLiterals here (unlike view/column DDL) to preserve exported row literals; keep redactInlineSecrets, stripUnsafeControlChars, MAX_INSERT_STATEMENTS_BYTES, and shared fenceNonce.
    inserts = buildInsertStatements(
      dataResult.rows,
      tableName,
      schemaName,
      fenceNonce,
    );
  }
  await sendProgress(progress, 3, 3, "Dump complete");
  return inserts;
}

export async function fetchOwnedSequencesDdl(
  adapter: PostgresAdapter,
  schemaName: string,
  tableName: string,
): Promise<string> {
  const res = await adapter.executeQuery(
    `SELECT s.relname as seq_name, sn.nspname as seq_schema FROM pg_class s
     JOIN pg_namespace sn ON sn.oid = s.relnamespace
     JOIN pg_depend d ON d.objid = s.oid JOIN pg_class t ON d.refobjid = t.oid
     JOIN pg_namespace n ON t.relnamespace = n.oid
     WHERE s.relkind = 'S' AND d.classid = 'pg_class'::regclass
       AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')
       AND t.relname = $1 AND n.nspname = $2`,
    [tableName, schemaName],
  );
  return (res.rows ?? [])
    .map(
      (r) => {
        const seqSchema =
          typeof r["seq_schema"] === "string" ? r["seq_schema"] : schemaName;
        return `CREATE SEQUENCE IF NOT EXISTS ${sanitizeTableName(String(r["seq_name"]), seqSchema)};\n`;
      },
    )
    .join("");
}

export async function validateDumpTargets(
  adapter: PostgresAdapter,
  schema: string | undefined,
  table: string | undefined,
): Promise<void> {
  if (schema !== undefined) validateIdentifier(schema);
  const t = table !== undefined ? parseDumpTarget(table, schema) : null;
  if (t !== null) {
    validateIdentifier(t.schemaName);
    validateIdentifier(t.tableName);
  }
  const [schemaRes, tableRes] = await Promise.all([
    schema !== undefined
      ? adapter.executeQuery("SELECT 1 FROM pg_namespace WHERE nspname = $1", [
          schema,
        ])
      : Promise.resolve(null),
    t !== null
      ? adapter.executeQuery(
          "SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relname = $1 AND n.nspname = $2",
          [t.tableName, t.schemaName],
        )
      : Promise.resolve(null),
  ]);
  if (
    schema !== undefined &&
    (schemaRes?.rows === undefined || schemaRes.rows.length === 0)
  ) {
    throw new Error(`Schema "${schema}" does not exist`);
  }
  if (
    t !== null &&
    (tableRes?.rows === undefined || tableRes.rows.length === 0)
  ) {
    throw new Error(`relation "${t.tableName}" does not exist`);
  }
}
