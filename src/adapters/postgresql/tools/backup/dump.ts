/**
 * PostgreSQL Backup Tools - Dump Operations
 *
 * DDL generation tools: dump_table, dump_schema.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  ValidationError,
  type ToolDefinition,
  type RequestContext,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  DumpSchemaSchemaBase,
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
} from "../../../../utils/identifiers.js";
import {
  createResponseFenceNonce,
  fenceUntrustedContent,
  redactInlineSecrets,
  redactPgSqlLiterals,
  stripUnsafeControlChars,
} from "../../../../utils/log-sanitizer.js";
import { sanitizeShellDoubleQuotedArg } from "../../../../utils/pg-sql-fragments.js";
import {
  MAX_DUMP_DDL_CHARS,
  appendTableData,
  dumpSequenceDdl,
  dumpViewDdl,
  fetchOwnedSequencesDdl,
  fetchPartitionClause,
  formatDefaultValue,
  parseDumpTarget,
  validateDumpTargets,
} from "./dump-helpers.js";

function formatTableColumnsDdl(
  columns: {
    name: string;
    type: string;
    defaultValue?: unknown;
    notNull?: boolean | undefined;
    nullable?: boolean | undefined;
  }[] = [],
): string {
  return columns
    .map((col) => {
      let def = `    ${sanitizeIdentifier(col.name)} ${col.type}`;
      if (col.defaultValue !== undefined && col.defaultValue !== null) {
        const rawDefault = formatDefaultValue(col.defaultValue).slice(
          0,
          MAX_DUMP_DDL_CHARS + 512,
        );
        // [INVARIANT]: Match log-sanitizer.ts canonical redaction order (SQL literals -> inline secrets -> control chars, preserving newlines) before slicing.
        def += ` DEFAULT ${stripUnsafeControlChars(redactInlineSecrets(redactPgSqlLiterals(rawDefault)), true).slice(0, MAX_DUMP_DDL_CHARS)}`;
      }
      if (col.notNull ?? col.nullable === false) def += " NOT NULL";
      return def;
    })
    .join(",\n");
}

async function handleDumpTable(
  adapter: PostgresAdapter,
  params: unknown,
  context: RequestContext,
): Promise<Record<string, unknown>> {
  const parsed = DumpTableSchema.parse(params);
  if (!parsed.table || parsed.table.trim() === "") {
    throw new ValidationError("Validation error: table parameter is required");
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
    return dumpViewDdl(adapter, schemaName, tableName, relkind, parsed.includeData);
  }

  const isPartitionedTable = relkind === "p";
  const [partitionInfo, sequenceDdls, tableInfo] = await Promise.all([
    isPartitionedTable
      ? fetchPartitionClause(adapter, schemaName, tableName)
      : Promise.resolve({ clause: "", failed: false }),
    fetchOwnedSequencesDdl(adapter, schemaName, tableName),
    adapter.describeTable(tableName, schemaName),
  ]);
  const columns = formatTableColumnsDdl(tableInfo.columns);

  const fenceNonce = createResponseFenceNonce();
  const result: {
    success: boolean;
    partial?: boolean;
    warning?: string;
    ddl: string;
    type?: string;
    insertStatements?: string;
    truncated?: boolean;
    note: string;
  } = {
    success: true,
    ...(partitionInfo.failed
      ? {
          partial: true,
          warning: "Partition metadata query failed; PARTITION BY clause omitted.",
        }
      : {}),
    ddl: fenceUntrustedContent(
      stripUnsafeControlChars(redactInlineSecrets(`${sequenceDdls}CREATE TABLE ${sanitizeTableName(tableName, schemaName)} (\n${columns}\n)${partitionInfo.clause};`.slice(0, MAX_DUMP_DDL_CHARS + 512)), true).slice(0, MAX_DUMP_DDL_CHARS),
      MAX_DUMP_DDL_CHARS,
      fenceNonce,
    ),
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
      fenceNonce,
    );
    if (inserts !== undefined) {
      result.insertStatements = inserts.sql;
      if (inserts.truncated) {
        result.truncated = true;
      }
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

export function createDumpSchemaTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_dump_schema",
    description: "Get the pg_dump command for a schema or database.",
    group: "backup",
    inputSchema: DumpSchemaSchemaBase,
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
