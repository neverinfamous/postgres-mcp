/**
 * PostgreSQL Partitioning Tools - Create Partitioned Table
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { write } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { ValidationError } from "../../../../types/index.js";
import {
  sanitizeIdentifier,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import {
  assertSafeColumnType,
  assertSafeSqlFragment,
} from "../../../../utils/pg-sql-fragments.js";
import {
  CreatePartitionedTableSchema,
  CreatePartitionedTableSchemaBase,
  CreatePartitionedTableOutputSchema,
} from "../../schemas/index.js";
import { asOptionalString } from "../../../../utils/type-guards.js";
import { parseSchemaTable } from "./management.js";

type PartitionedTableInput = ReturnType<
  typeof CreatePartitionedTableSchema.parse
>;
type ColumnDef = NonNullable<PartitionedTableInput["columns"]>[number];

function validatePartitionPrimaryKey(
  partitionKeyColumns: readonly string[],
  columns: readonly ColumnDef[],
  primaryKey: readonly string[] | undefined,
): string | null {
  if (primaryKey && primaryKey.length > 0) {
    const missingColumns = partitionKeyColumns.filter(
      (col) => !primaryKey.includes(col),
    );
    if (missingColumns.length > 0) {
      return (
        `Primary key must include all partition key columns. ` +
        `Missing: [${missingColumns.join(", ")}]. ` +
        `Got primaryKey: [${primaryKey.join(", ")}], partitionKey columns: [${partitionKeyColumns.join(", ")}]. ` +
        `PostgreSQL requires all partition key columns to be part of primary key constraints on partitioned tables.`
      );
    }
    return null;
  }

  const columnsWithPK = columns.filter((col) => col.primaryKey === true);
  if (columnsWithPK.length > 0) {
    const pkColumnNames = columnsWithPK.map((col) => col.name);
    const missingCols = partitionKeyColumns.filter(
      (col) => !pkColumnNames.includes(col),
    );
    if (missingCols.length > 0) {
      return (
        `Primary key must include all partition key columns. ` +
        `Missing: [${missingCols.join(", ")}]. ` +
        `Columns with primaryKey: true: [${pkColumnNames.join(", ")}], partitionKey columns: [${partitionKeyColumns.join(", ")}]. ` +
        `PostgreSQL requires all partition key columns to be part of primary key constraints on partitioned tables.`
      );
    }
  }

  return null;
}

function buildColumnDefinition(
  col: ColumnDef,
  useTableLevelPK: boolean,
): string {
  let def = `${sanitizeIdentifier(col.name)} ${assertSafeColumnType(col.type)}`;

  if (col.notNull === true || col.nullable === false) {
    def += " NOT NULL";
  }

  if (col.default !== undefined) {
    if (col.default === null) {
      def += " DEFAULT NULL";
    } else if (typeof col.default === "string") {
      // [INTENT]: String defaults are always coerced to single-quoted SQL literals (expressions like now() are not evaluated).
      let defaultVal = col.default;
      if (
        defaultVal.length >= 2 &&
        ((defaultVal.startsWith("'") && defaultVal.endsWith("'")) ||
          (defaultVal.startsWith('"') && defaultVal.endsWith('"')))
      ) {
        defaultVal = defaultVal.slice(1, -1);
      }
      const escapedVal = defaultVal.replace(/'/g, "''");
      def += ` DEFAULT '${escapedVal}'`;
    } else if (typeof col.default === "number") {
      if (!Number.isFinite(col.default)) {
        throw new ValidationError("column default number must be finite");
      }
      def += ` DEFAULT ${String(col.default)}`;
    } else {
      def += ` DEFAULT ${String(col.default)}`;
    }
  }

  if (col.unique === true) {
    def += " UNIQUE";
  }

  if (col.primaryKey === true && !useTableLevelPK) {
    def += " PRIMARY KEY";
  }

  return def;
}

const VALID_PARTITION_STRATEGIES = new Set(["RANGE", "LIST", "HASH"]);

function buildCreatePartitionedTableSql(
  parsed: PartitionedTableInput,
  parsedName: { table: string; schema: string },
  useTableLevelPK: boolean,
): string {
  const { columns, partitionBy, partitionKey, primaryKey, ifNotExists } = parsed;
  const columnDefs = (columns ?? [])
    .map((col) => buildColumnDefinition(col, useTableLevelPK))
    .join(",\n  ");
  const tableConstraints =
    primaryKey !== undefined && primaryKey.length > 0
      ? `,\n  PRIMARY KEY (${primaryKey.map((col) => sanitizeIdentifier(col)).join(", ")})`
      : "";
  const resolvedPartitionBy = (partitionBy ?? "").trim().toUpperCase();
  if (!VALID_PARTITION_STRATEGIES.has(resolvedPartitionBy)) {
    throw new ValidationError(
      `Invalid partitionBy "${partitionBy ?? ""}". Allowed: RANGE, LIST, HASH`,
    );
  }
  const resolvedPartitionKey = assertSafeSqlFragment(
    partitionKey ?? "",
    "partitionKey",
    { allowNextval: false },
  );
  const tableName = sanitizeTableName(parsedName.table, parsedName.schema);
  return `CREATE TABLE ${ifNotExists ? "IF NOT EXISTS " : ""}${tableName} (\n  ${columnDefs}${tableConstraints}\n) PARTITION BY ${resolvedPartitionBy} (${resolvedPartitionKey})`;
}

function stripBalancedOuterParens(raw: string): string {
  const s = raw.trim();
  if (!s.startsWith("(") || !s.endsWith(")")) return s;
  let depth = 0;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote !== null) {
      if (ch === quote) {
        if (s[i + 1] === quote) i++;
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0 && i < s.length - 1) return s;
    }
  }
  return depth === 0 ? s.slice(1, -1) : s;
}

function splitPartitionKeyColumns(rawKey: string): string[] {
  const inner = stripBalancedOuterParens(rawKey);
  const parts: string[] = [];
  let depth = 0;
  let quote: "'" | '"' | null = null;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote !== null) {
      if (ch === quote) {
        if (inner[i + 1] === quote) i++;
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    else if (ch === "," && depth === 0) {
      parts.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(inner.slice(start).trim());
  const cols: string[] = [];
  for (const p of parts) {
    if (p.length >= 2 && p.startsWith('"') && p.endsWith('"')) {
      cols.push(p.slice(1, -1).replace(/""/g, '"'));
    } else if (/^[a-zA-Z_][a-zA-Z0-9_$]*$/.test(p)) {
      cols.push(p);
    }
  }
  return cols;
}

async function handleCreatePartitionedTable(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  let parsed: PartitionedTableInput;
  try {
    parsed = CreatePartitionedTableSchema.parse(params);
  } catch (zodError: unknown) {
    return formatHandlerErrorResponse(zodError, {
      tool: "pg_create_partitioned_table",
    });
  }

  const { name, schema, columns, partitionBy, partitionKey, primaryKey, ifNotExists } =
    parsed;
  const resolvedName = name ?? "";
  const partitionKeyColumns = splitPartitionKeyColumns(partitionKey ?? "");

  const pkError = validatePartitionPrimaryKey(
    partitionKeyColumns,
    columns ?? [],
    primaryKey,
  );
  if (pkError !== null) {
    return formatHandlerErrorResponse(new ValidationError(pkError), {
      tool: "pg_create_partitioned_table",
      table: resolvedName,
      ...(schema !== undefined && { schema }),
    });
  }

  let parsedName: { table: string; schema: string } | undefined;
  try {
    const useTableLevelPK = Boolean(primaryKey && primaryKey.length > 0);
    parsedName = parseSchemaTable(resolvedName, schema);
    const sql = buildCreatePartitionedTableSql(parsed, parsedName, useTableLevelPK);
    if (ifNotExists) {
      // [INVARIANT]: Check pg_class.relkind across all relation types so non-partitioned
      // tables, views, sequences, or indexes never silently no-op under IF NOT EXISTS.
      const checkResult = await adapter.executeQuery(
        `SELECT c.relkind FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2`,
        [parsedName.schema, parsedName.table],
      );
      const existingRow = checkResult.rows?.[0];
      if (existingRow !== undefined) {
        const relkind = asOptionalString(existingRow["relkind"]);
        if (relkind !== "p") {
          throw new ValidationError(
            `Cannot create partitioned table '${parsedName.schema}.${parsedName.table}': relation already exists with incompatible type (relkind='${relkind ?? "unknown"}').`,
          );
        }
        return {
          success: true,
          table: `${parsedName.schema}.${parsedName.table}`,
          partitionBy,
          partitionKey,
          ...(useTableLevelPK && { primaryKey }),
          alreadyExists: true,
        };
      }
    }

    await adapter.executeQuery(sql);
    return {
      success: true,
      table: `${parsedName.schema}.${parsedName.table}`,
      partitionBy,
      partitionKey,
      ...(useTableLevelPK && { primaryKey }),
      ...(ifNotExists && { alreadyExists: false }),
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_create_partitioned_table",
      table: parsedName?.table ?? resolvedName,
      ...(parsedName !== undefined
        ? { schema: parsedName.schema }
        : schema !== undefined
          ? { schema }
          : {}),
    });
  }
}

export function createPartitionedTableTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_create_partitioned_table",
    description:
      "Create a partitioned table. Columns: notNull, primaryKey, unique, default. Note: primaryKey/unique must include the partition key column.",
    group: "partitioning",
    inputSchema: CreatePartitionedTableSchemaBase,
    outputSchema: CreatePartitionedTableOutputSchema,
    annotations: write("Create Partitioned Table"),
    icons: getToolIcons("partitioning", write("Create Partitioned Table")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleCreatePartitionedTable(adapter, params),
  };
}
