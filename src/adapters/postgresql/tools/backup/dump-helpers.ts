/**
 * PostgreSQL Backup Tools - Dump Helpers
 *
 * Handles sequence/view/partition DDL generation and target validation (row INSERT helpers re-exported from `./dump-data-helpers.ts`).
 * [INVARIANT]: Redacts SQL literals in view DDL here (column DDL redaction is in `dump.ts`; exported row literal preservation is in `dump-data-helpers.ts`).
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import { ValidationError } from "../../../../types/index.js";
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
export {
  MAX_DUMP_DATA_LIMIT,
  MAX_INSERT_STATEMENTS_BYTES,
  appendTableData,
} from "./dump-data-helpers.js";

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
  includeData?: boolean,
): Promise<Record<string, unknown>> {
  const createType = relkind === "m" ? "MATERIALIZED VIEW" : "VIEW";
  const type = relkind === "m" ? "materialized_view" : "view";
  const includeDataWarning =
    includeData === true
      ? `includeData is ignored for ${type === "materialized_view" ? "materialized views" : "views"} - use SELECT queries to read view rows.`
      : undefined;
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
        ...(includeDataWarning !== undefined ? { warning: includeDataWarning } : {}),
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
    warning:
      includeDataWarning !== undefined
        ? `View definition query failed; returned stub DDL is incomplete. ${includeDataWarning}`
        : "View definition query failed; returned stub DDL is incomplete.",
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

const PARTITION_STRATEGY_MAP = new Map<string, string>([
  ["r", "RANGE"],
  ["l", "LIST"],
  ["h", "HASH"],
]);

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

    const strategy = partRow["partstrat"];
    const strategyKeyword =
      typeof strategy === "string"
        ? (PARTITION_STRATEGY_MAP.get(strategy) ?? "RANGE")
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
