/**
 * PostgreSQL Backup Tools - Dump Operations
 *
 * DDL generation tools: dump_table, dump_schema.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  DumpSchemaSchema,
  DumpTableSchemaBase,
  DumpTableSchema,
  DumpTableOutputSchema,
  DumpSchemaOutputSchema,
} from "../../schemas/index.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  sanitizeIdentifier,
  sanitizeTableName,
  validateIdentifier,
} from "../../../../utils/identifiers.js";
import { sanitizeShellDoubleQuotedArg } from "../../../../utils/pg-sql-fragments.js";
import {
  sendProgress,
  buildProgressContext,
} from "../../../../utils/progress-utils.js";

function parseDumpTarget(
  table: string,
  schema: string | undefined,
): { schemaName: string; tableName: string } {
  if (table.includes(".")) {
    const parts = table.split(".");
    if (parts.length === 2 && parts[0] && parts[1]) {
      return { schemaName: parts[0], tableName: parts[1] };
    }
  }
  return { schemaName: schema ?? "public", tableName: table };
}

function asNumericString(val: unknown): string | null {
  return typeof val === "number" || typeof val === "bigint"
    ? String(val)
    : null;
}

async function dumpSequenceDdl(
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
      const incrRaw = seq["increment_by"];
      const incrVal =
        typeof incrRaw === "number" || typeof incrRaw === "bigint"
          ? Number(incrRaw)
          : null;
      const minVal = asNumericString(seq["min_value"]);
      const maxVal = asNumericString(seq["max_value"]);

      const parts = [
        startVal !== null ? ` START ${startVal}` : "",
        incrVal !== null && incrVal !== 1 ? ` INCREMENT ${String(incrVal)}` : "",
        minVal !== null ? ` MINVALUE ${minVal}` : "",
        maxVal !== null ? ` MAXVALUE ${maxVal}` : "",
        seq["cycle"] === true ? " CYCLE" : "",
      ].join("");

      return {
        success: true,
        ddl: `CREATE SEQUENCE ${sanitizeTableName(tableName, schemaName)}${parts};`,
        type: "sequence",
        note: "Use pg_list_sequences to see all sequences.",
        ...warning,
      };
    }
  } catch {
    // Fallback to basic DDL
  }
  return {
    success: true,
    ddl: `CREATE SEQUENCE ${sanitizeTableName(tableName, schemaName)};`,
    type: "sequence",
    note: "Basic CREATE SEQUENCE. Use pg_list_sequences for details.",
    ...warning,
  };
}

async function dumpViewDdl(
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
      return {
        success: true,
        ddl: `CREATE ${createType} ${sanitizeTableName(tableName, schemaName)} AS\n${definition.trim()}`,
        type,
        note: "Use pg_list_views to see all views.",
      };
    }
  } catch {
    // Fallback to stub DDL
  }
  return {
    success: true,
    ddl: `-- Unable to retrieve ${createType.toLowerCase()} definition\nCREATE ${createType} ${sanitizeTableName(tableName, schemaName)} AS SELECT ...;`,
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

async function fetchPartitionClause(
  adapter: PostgresAdapter,
  schemaName: string,
  tableName: string,
): Promise<string> {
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
    if (!partRow) return "";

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
    return columnList !== ""
      ? ` PARTITION BY ${strategyKeyword} (${columnList})`
      : "";
  } catch {
    return "";
  }
}

function formatDefaultValue(defaultValue: unknown): string {
  if (typeof defaultValue === "object") {
    return JSON.stringify(defaultValue);
  }
  if (
    typeof defaultValue === "string" ||
    typeof defaultValue === "number" ||
    typeof defaultValue === "boolean"
  ) {
    return String(defaultValue);
  }
  return JSON.stringify(defaultValue);
}

function formatInsertValue(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (value instanceof Date) {
    const pgTimestamp = value.toISOString().replace("T", " ").replace("Z", "");
    return `'${pgTimestamp}'`;
  }
  if (typeof value === "string") {
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(value)) {
      const pgTimestamp = value
        .replace("T", " ")
        .replace("Z", "")
        .replace(/\.\d+$/, "");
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
  return `'${JSON.stringify(value).replace(/'/g, "''")}'::jsonb`;
}

function buildInsertStatements(
  rows: Record<string, unknown>[],
  tableName: string,
  schemaName: string,
): string | undefined {
  const firstRow = rows[0];
  if (firstRow === undefined) return undefined;
  const cols = Object.keys(firstRow)
    .map((c) => sanitizeIdentifier(c))
    .join(", ");
  const qualified = sanitizeTableName(tableName, schemaName);
  return rows
    .map((row) => {
      const vals = Object.entries(row)
        .map(([, value]) => formatInsertValue(value))
        .join(", ");
      return `INSERT INTO ${qualified} (${cols}) VALUES (${vals});`;
    })
    .join("\n");
}

async function appendTableData(
  adapter: PostgresAdapter,
  context: RequestContext,
  schemaName: string,
  tableName: string,
  limit: number | undefined,
): Promise<string | undefined> {
  if (
    limit !== undefined &&
    (!Number.isInteger(limit) || limit < 0)
  ) {
    throw new Error("Validation error: limit must be a non-negative integer");
  }
  const effectiveLimit = limit === 0 ? null : (limit ?? 500);
  const limitClause =
    effectiveLimit !== null ? ` LIMIT ${String(effectiveLimit)}` : "";
  const progress = buildProgressContext(context);
  await sendProgress(progress, 1, 3, "Fetching table data...");

  const dataResult = await adapter.executeQuery(
    `SELECT * FROM ${sanitizeTableName(tableName, schemaName)}${limitClause}`,
  );
  let inserts: string | undefined;
  if (dataResult.rows !== undefined && dataResult.rows.length > 0) {
    await sendProgress(
      progress,
      2,
      3,
      `Processing ${String(dataResult.rows.length)} rows...`,
    );
    inserts = buildInsertStatements(dataResult.rows, tableName, schemaName);
  }
  await sendProgress(progress, 3, 3, "Dump complete");
  return inserts;
}

async function fetchOwnedSequencesDdl(
  adapter: PostgresAdapter,
  schemaName: string,
  tableName: string,
): Promise<string> {
  const res = await adapter.executeQuery(
    `SELECT s.relname as seq_name FROM pg_class s
     JOIN pg_depend d ON d.objid = s.oid JOIN pg_class t ON d.refobjid = t.oid
     JOIN pg_namespace n ON t.relnamespace = n.oid
     WHERE s.relkind = 'S' AND t.relname = $1 AND n.nspname = $2`,
    [tableName, schemaName],
  );
  return (res.rows ?? [])
    .map((r) => `CREATE SEQUENCE IF NOT EXISTS ${sanitizeTableName(String(r["seq_name"]), schemaName)};\n`)
    .join("");
}

async function handleDumpTable(
  adapter: PostgresAdapter,
  params: unknown,
  context: RequestContext,
): Promise<Record<string, unknown>> {
  const parsed = DumpTableSchema.parse(params);
  if (!parsed.table || parsed.table.trim() === "") {
    throw new Error("Validation error: table parameter is required");
  }

  const { schemaName, tableName } = parseDumpTarget(parsed.table, parsed.schema);
  const relkindResult = await adapter.executeQuery(
    `SELECT relkind FROM pg_class c
     JOIN pg_namespace n ON c.relnamespace = n.oid
     WHERE n.nspname = $1 AND c.relname = $2`,
    [schemaName, tableName],
  );
  const relkind = relkindResult.rows?.[0]?.["relkind"];

  if (relkind === "S") {
    return dumpSequenceDdl(adapter, schemaName, tableName, parsed.includeData);
  }
  if (relkind === "v" || relkind === "m") {
    return dumpViewDdl(adapter, schemaName, tableName, relkind);
  }

  const isPartitionedTable = relkind === "p";
  const [partitionClause, sequenceDdls, tableInfo] = await Promise.all([
    isPartitionedTable
      ? fetchPartitionClause(adapter, schemaName, tableName)
      : Promise.resolve(""),
    fetchOwnedSequencesDdl(adapter, schemaName, tableName),
    adapter.describeTable(tableName, schemaName),
  ]);
  const columns =
    tableInfo.columns
      ?.map((col) => {
        let def = `    ${sanitizeIdentifier(col.name)} ${col.type}`;
        if (col.defaultValue !== undefined && col.defaultValue !== null) {
          def += ` DEFAULT ${formatDefaultValue(col.defaultValue)}`;
        }
        if (!col.nullable) def += " NOT NULL";
        return def;
      })
      .join(",\n") ?? "";

  const result: {
    success: boolean;
    ddl: string;
    type?: string;
    insertStatements?: string;
    note: string;
  } = {
    success: true,
    ddl: `${sequenceDdls}CREATE TABLE ${sanitizeTableName(tableName, schemaName)} (\n${columns}\n)${partitionClause};`,
    type: isPartitionedTable ? "partitioned_table" : "table",
    note: isPartitionedTable
      ? "For partition children use pg_list_partitions, for indexes use pg_get_indexes, for constraints use pg_list_constraints."
      : "Basic CREATE TABLE only. For indexes use pg_get_indexes, for constraints use pg_list_constraints.",
  };

  if (parsed.includeData) {
    const inserts = await appendTableData(
      adapter,
      context,
      schemaName,
      tableName,
      parsed.limit,
    );
    if (inserts !== undefined) {
      result.insertStatements = inserts;
    }
  }

  return result;
}

export function createDumpTableTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_dump_table",
    description:
      "Generate DDL for a table or sequence. Returns CREATE TABLE for tables, CREATE SEQUENCE for sequences.",
    group: "backup",
    inputSchema: DumpTableSchemaBase,
    outputSchema: DumpTableOutputSchema,
    annotations: readOnly("Dump Table"),
    icons: getToolIcons("backup", readOnly("Dump Table")),
    handler: async (params: unknown, context: RequestContext) => {
      try {
        return await handleDumpTable(adapter, params, context);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, { tool: "pg_dump_table" });
      }
    },
  };
}

async function validateDumpTargets(
  adapter: PostgresAdapter,
  schema: string | undefined,
  table: string | undefined,
): Promise<void> {
  if (schema !== undefined) validateIdentifier(schema);
  const t = table !== undefined ? parseDumpTarget(table, schema) : null;
  if (t !== null) { validateIdentifier(t.schemaName); validateIdentifier(t.tableName); }
  const [schemaRes, tableRes] = await Promise.all([
    schema !== undefined ? adapter.executeQuery("SELECT 1 FROM pg_namespace WHERE nspname = $1", [schema]) : Promise.resolve(null),
    t !== null ? adapter.executeQuery("SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relname = $1 AND n.nspname = $2", [t.tableName, t.schemaName]) : Promise.resolve(null),
  ]);
  if (schema !== undefined && schemaRes?.rows?.length === 0) throw new Error(`Schema "${schema}" does not exist`);
  if (t !== null && (tableRes?.rows === undefined || tableRes.rows.length === 0)) throw new Error(`relation "${t.tableName}" does not exist`);
}

export function createDumpSchemaTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_dump_schema",
    description: "Get the pg_dump command for a schema or database.",
    group: "backup",
    inputSchema: DumpSchemaSchema,
    outputSchema: DumpSchemaOutputSchema,
    annotations: readOnly("Dump Schema"),
    icons: getToolIcons("backup", readOnly("Dump Schema")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { table, schema, filename } = DumpSchemaSchema.parse(params);
        await validateDumpTargets(adapter, schema, table);

        let command = "pg_dump --format=custom --verbose";
        if (schema) {
          command += ` --schema=${sanitizeShellDoubleQuotedArg(schema, "schema")}`;
        }
        if (table) {
          command += ` --table=${sanitizeShellDoubleQuotedArg(table, "table")}`;
        }

        const outputFilename = filename ?? "backup.dump";
        const quotedFilename = sanitizeShellDoubleQuotedArg(
          outputFilename,
          "filename",
          { rejectLeadingDash: true },
        );
        const sqlExtWarning = outputFilename.endsWith(".sql")
          ? "Warning: Using .sql extension with --format=custom produces binary output. Use .dump extension or --format=plain for SQL text output."
          : undefined;
        command += ` --file=${quotedFilename} $POSTGRES_CONNECTION_STRING`;

        return {
          success: true,
          command,
          ...(schema !== undefined &&
            table !== undefined && {
              warning:
                "Both --schema and --table specified. The --table flag may match tables in other schemas if not schema-qualified.",
            }),
          ...(sqlExtWarning !== undefined && { formatWarning: sqlExtWarning }),
          notes: [
            "Replace $POSTGRES_CONNECTION_STRING with your connection string",
            "Use --format=plain for SQL output (recommended for .sql extension)",
            "Add --data-only to exclude schema",
            "Add --schema-only to exclude data",
          ],
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, { tool: "pg_dump_schema" });
      }
    },
  };
}
