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
  // Output schemas
  DumpTableOutputSchema,
  DumpSchemaOutputSchema,
} from "../../schemas/index.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  sanitizeIdentifier,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import { sendProgress, buildProgressContext } from "../../../../utils/progress-utils.js";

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
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = DumpTableSchema.parse(params);

        // Validate required table parameter
        if (!parsed.table || parsed.table.trim() === "") {
          throw new Error("Validation error: table parameter is required");
        }

        // Parse schema.table format (e.g., 'public.users' -> schema='public', table='users')
        // If table contains a dot, always parse it as schema.table (embedded schema takes priority)
        let tableName = parsed.table;
        let schemaName = parsed.schema ?? "public";

        if (parsed.table.includes(".")) {
          const parts = parsed.table.split(".");
          if (parts.length === 2 && parts[0] && parts[1]) {
            schemaName = parts[0];
            tableName = parts[1];
          }
        }

        // Check if it's a sequence by querying pg_class
        const relkindResult = await adapter.executeQuery(
          `
                SELECT relkind FROM pg_class c
                JOIN pg_namespace n ON c.relnamespace = n.oid
                WHERE n.nspname = $1 AND c.relname = $2
            `,
          [schemaName, tableName],
        );
        const relkind = relkindResult.rows?.[0]?.["relkind"];

        // relkind 'S' = sequence
        if (relkind === "S") {
          // Use pg_sequence system catalog (works in all PostgreSQL versions 10+)
          // Fallback to basic DDL if query fails
          try {
            const seqInfo = await adapter.executeQuery(
              `
                        SELECT s.seqstart as start_value, s.seqincrement as increment_by,
                               s.seqmin as min_value, s.seqmax as max_value, s.seqcycle as cycle
                        FROM pg_sequence s
                        JOIN pg_class c ON s.seqrelid = c.oid
                        JOIN pg_namespace n ON c.relnamespace = n.oid
                        WHERE n.nspname = $1 AND c.relname = $2
                    `,
              [schemaName, tableName],
            );
            const seq = seqInfo.rows?.[0];
            if (seq !== undefined) {
              const startVal =
                typeof seq["start_value"] === "number" ||
                typeof seq["start_value"] === "bigint"
                  ? String(seq["start_value"])
                  : null;
              const incrVal =
                typeof seq["increment_by"] === "number" ||
                typeof seq["increment_by"] === "bigint"
                  ? Number(seq["increment_by"])
                  : null;
              const minVal =
                typeof seq["min_value"] === "number" ||
                typeof seq["min_value"] === "bigint"
                  ? String(seq["min_value"])
                  : null;
              const maxVal =
                typeof seq["max_value"] === "number" ||
                typeof seq["max_value"] === "bigint"
                  ? String(seq["max_value"])
                  : null;

              const startValue = startVal !== null ? ` START ${startVal}` : "";
              const increment =
                incrVal !== null && incrVal !== 1
                  ? ` INCREMENT ${String(incrVal)}`
                  : "";
              const minValue = minVal !== null ? ` MINVALUE ${minVal}` : "";
              const maxValue = maxVal !== null ? ` MAXVALUE ${maxVal}` : "";
              const cycle = seq["cycle"] === true ? " CYCLE" : "";
              const ddl = `CREATE SEQUENCE ${sanitizeTableName(tableName, schemaName)}${startValue}${increment}${minValue}${maxValue}${cycle};`;
              return {
                success: true,
                ddl,
                type: "sequence",
                note: "Use pg_list_sequences to see all sequences.",
                ...(parsed.includeData === true && {
                  warning:
                    "includeData is ignored for sequences - sequences have no row data to export",
                }),
              };
            }
          } catch {
            // Query failed, use basic DDL
          }
          // Fallback if pg_sequence query fails
          return {
            success: true,
            ddl: `CREATE SEQUENCE ${sanitizeTableName(tableName, schemaName)};`,
            type: "sequence",
            note: "Basic CREATE SEQUENCE. Use pg_list_sequences for details.",
            ...(parsed.includeData === true && {
              warning:
                "includeData is ignored for sequences - sequences have no row data to export",
            }),
          };
        }

        // relkind 'v' = view, 'm' = materialized view
        if (relkind === "v" || relkind === "m") {
          try {
            const viewDefResult = await adapter.executeQuery(
              `
                        SELECT definition FROM pg_views
                        WHERE schemaname = $1 AND viewname = $2
                    `,
              [schemaName, tableName],
            );
            const definition = viewDefResult.rows?.[0]?.["definition"];
            if (typeof definition === "string") {
              const createType = relkind === "m" ? "MATERIALIZED VIEW" : "VIEW";
              const ddl = `CREATE ${createType} ${sanitizeTableName(tableName, schemaName)} AS\n${definition.trim()}`;
              return {
                success: true,
                ddl,
                type: relkind === "m" ? "materialized_view" : "view",
                note: `Use pg_list_views to see all views.`,
              };
            }
          } catch {
            // Query failed, use basic DDL
          }
          // Fallback for views
          const createType = relkind === "m" ? "MATERIALIZED VIEW" : "VIEW";
          return {
            success: true,
            ddl: `-- Unable to retrieve ${createType.toLowerCase()} definition\nCREATE ${createType} ${sanitizeTableName(tableName, schemaName)} AS SELECT ...;`,
            type: relkind === "m" ? "materialized_view" : "view",
            note: "View definition could not be retrieved. Use pg_list_views for details.",
          };
        }

        // Check if it's a partitioned table (relkind 'p') and get partition info
        let partitionClause = "";
        const isPartitionedTable = relkind === "p";

        if (isPartitionedTable) {
          try {
            // Query pg_partitioned_table to get partition strategy and key columns
            const partInfo = await adapter.executeQuery(
              `
            SELECT pt.partstrat,
                   array_agg(a.attname ORDER BY partattrs.ord) as partition_columns
            FROM pg_partitioned_table pt
            JOIN pg_class c ON pt.partrelid = c.oid
            JOIN pg_namespace n ON c.relnamespace = n.oid
            CROSS JOIN LATERAL unnest(pt.partattrs) WITH ORDINALITY AS partattrs(attnum, ord)
            JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = partattrs.attnum
            WHERE n.nspname = $1 AND c.relname = $2
            GROUP BY pt.partstrat
          `,
              [schemaName, tableName],
            );

            const partRow = partInfo.rows?.[0];
            if (partRow) {
              const strategy = partRow["partstrat"];
              const columns = partRow["partition_columns"];

              // Map strategy code to keyword
              const strategyMap: Record<string, string> = {
                r: "RANGE",
                l: "LIST",
                h: "HASH",
              };
              const strategyKeyword =
                typeof strategy === "string"
                  ? (strategyMap[strategy] ?? "RANGE")
                  : "RANGE";

              // Build column list - PostgreSQL returns array_agg as string like "{col1,col2}"
              let columnList = "";
              if (Array.isArray(columns)) {
                columnList = columns
                  .map((c) => sanitizeIdentifier(String(c)))
                  .join(", ");
              } else if (typeof columns === "string") {
                // Parse PostgreSQL array literal format: "{col1,col2}" -> ["col1", "col2"]
                const parsed = columns
                  .replace(/^\{/, "")
                  .replace(/\}$/, "")
                  .split(",")
                  .filter((c) => c.length > 0);
                columnList = parsed
                  .map((c) => sanitizeIdentifier(c.trim()))
                  .join(", ");
              }

              if (columnList) {
                partitionClause = ` PARTITION BY ${strategyKeyword} (${columnList})`;
              }
            }
          } catch {
            // Partition info query failed, continue without partition clause
          }
        }

        // Check for owned sequences
        const ownedSeqsResult = await adapter.executeQuery(
          `SELECT s.relname as seq_name
           FROM pg_class s
           JOIN pg_depend d ON d.objid = s.oid
           JOIN pg_class t ON d.refobjid = t.oid
           JOIN pg_namespace n ON t.relnamespace = n.oid
           WHERE s.relkind = 'S' AND t.relname = $1 AND n.nspname = $2`,
          [tableName, schemaName],
        );
        const ownedSeqs =
          ownedSeqsResult.rows?.map((r) => String(r["seq_name"])) ?? [];
        let sequenceDdls = "";
        for (const seq of ownedSeqs) {
          sequenceDdls += `CREATE SEQUENCE IF NOT EXISTS ${sanitizeTableName(seq, schemaName)};\n`;
        }

        const tableInfo = await adapter.describeTable(tableName, schemaName);

        const columns =
          tableInfo.columns
            ?.map((col) => {
              let def = `    ${sanitizeIdentifier(col.name)} ${col.type}`;
              if (col.defaultValue !== undefined && col.defaultValue !== null) {
                let defaultStr: string;
                if (typeof col.defaultValue === "object") {
                  defaultStr = JSON.stringify(col.defaultValue);
                } else if (
                  typeof col.defaultValue === "string" ||
                  typeof col.defaultValue === "number" ||
                  typeof col.defaultValue === "boolean"
                ) {
                  defaultStr = String(col.defaultValue);
                } else {
                  defaultStr = JSON.stringify(col.defaultValue);
                }
                def += ` DEFAULT ${defaultStr}`;
              }
              if (!col.nullable) def += " NOT NULL";
              return def;
            })
            .join(",\n") ?? "";

        const createTable = `${sequenceDdls}CREATE TABLE ${sanitizeTableName(tableName, schemaName)} (\n${columns}\n)${partitionClause};`;

        const result: {
          success: boolean;
          ddl: string;
          type?: string;
          insertStatements?: string;
          note: string;
        } = {
          success: true,
          ddl: createTable,
          type: isPartitionedTable ? "partitioned_table" : "table",
          note: isPartitionedTable
            ? "For partition children use pg_list_partitions, for indexes use pg_get_indexes, for constraints use pg_get_constraints."
            : "Basic CREATE TABLE only. For indexes use pg_get_indexes, for constraints use pg_get_constraints.",
        };

        if (parsed.includeData) {
          // Default limit is 500 to prevent large payloads, 0 means no limit
          const effectiveLimit =
            parsed.limit === 0 ? null : (parsed.limit ?? 500);
          const limitClause =
            effectiveLimit !== null ? ` LIMIT ${String(effectiveLimit)}` : "";
            
          const progress = buildProgressContext(_context);
          await sendProgress(progress, 1, 3, "Fetching table data...");
            
          const dataResult = await adapter.executeQuery(
            `SELECT * FROM ${sanitizeTableName(tableName, schemaName)}${limitClause}`,
          );
          if (dataResult.rows !== undefined && dataResult.rows.length > 0) {
            await sendProgress(progress, 2, 3, `Processing ${String(dataResult.rows.length)} rows...`);
            const firstRow = dataResult.rows[0];
            if (firstRow === undefined) return result;
            const cols = Object.keys(firstRow)
              .map((c) => sanitizeIdentifier(c))
              .join(", ");
            const inserts = dataResult.rows
              .map((row) => {
                const vals = Object.entries(row)
                  .map(([, value]) => {
                    if (value === null) return "NULL";
                    // Handle Date objects - format as PostgreSQL timestamp
                    if (value instanceof Date) {
                      const iso = value.toISOString();
                      // Convert ISO 8601 to PostgreSQL format: 'YYYY-MM-DD HH:MM:SS.mmm'
                      const pgTimestamp = iso
                        .replace("T", " ")
                        .replace("Z", "");
                      return `'${pgTimestamp}'`;
                    }
                    if (typeof value === "string") {
                      // Escape backslashes first, then single quotes (PostgreSQL string literal escaping)
                      const escaped = value
                        .replace(/\\/g, "\\\\")
                        .replace(/'/g, "''");
                      // Check if string looks like an ISO timestamp
                      if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(value)) {
                        // Convert ISO format to PostgreSQL format
                        const pgTimestamp = value
                          .replace("T", " ")
                          .replace("Z", "")
                          .replace(/\.\d+$/, "");
                        return `'${pgTimestamp.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
                      }
                      return `'${escaped}'`;
                    }
                    if (typeof value === "number" || typeof value === "boolean")
                      return String(value);
                    // For objects (JSONB, arrays), use PostgreSQL JSONB literal
                    return `'${JSON.stringify(value).replace(/\\/g, "\\\\").replace(/'/g, "''")}'::jsonb`;
                  })
                  .join(", ");
                return `INSERT INTO ${sanitizeTableName(tableName, schemaName)} (${cols}) VALUES (${vals});`;
              })
              .join("\n");
            result.insertStatements = inserts;
          }
          await sendProgress(progress, 3, 3, "Dump complete");
          // Add a tiny delay to ensure SSE flush before the HTTP POST response returns,
          // preventing the client from dropping trailing progress notifications.
          await new Promise(resolve => setTimeout(resolve, 100));
        }

        return result;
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
    inputSchema: DumpSchemaSchema,
    outputSchema: DumpSchemaOutputSchema,
    annotations: readOnly("Dump Schema"),
    icons: getToolIcons("backup", readOnly("Dump Schema")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { table, schema, filename } = DumpSchemaSchema.parse(params);

        if (schema) {
          // Verify schema exists
          const schemaResult = await adapter.executeQuery(
            "SELECT 1 FROM pg_namespace WHERE nspname = $1",
            [schema],
          );
          if (schemaResult.rows?.length === 0) {
            throw new Error(`Schema "${schema}" does not exist`);
          }
        }

        if (table) {
          // Verify table exists
          const checkSchema = schema ?? "public";
          let tableNamePart = table;
          let schemaNamePart = checkSchema;

          if (table.includes(".")) {
            const parts = table.split(".");
            if (parts.length === 2 && parts[0] && parts[1]) {
              schemaNamePart = parts[0];
              tableNamePart = parts[1];
            }
          }
          const tableExists = await adapter.executeQuery(
            "SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relname = $1 AND n.nspname = $2",
            [tableNamePart, schemaNamePart],
          );
          if (tableExists.rows === undefined || tableExists.rows.length === 0) {
            throw new Error(`relation "${tableNamePart}" does not exist`);
          }
        }

        let command = "pg_dump";
        command += " --format=custom";
        command += " --verbose";

        if (schema) {
          command += ` --schema="${schema}"`;
        }
        if (table) {
          command += ` --table="${table}"`;
        }

        // Warn if filename ends with .sql since custom format is binary
        const outputFilename = filename ?? "backup.dump";
        const sqlExtWarning = outputFilename.endsWith(".sql")
          ? "Warning: Using .sql extension with --format=custom produces binary output. Use .dump extension or --format=plain for SQL text output."
          : undefined;

        command += ` --file="${outputFilename}"`;
        command += " $POSTGRES_CONNECTION_STRING";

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
