/**
 * postgres-mcp — Schema Operations: Describe Helpers
 *
 * SQL queries, type guards, and row-mapping helpers for `queryDescribeTable`.
 */

import type { ColumnInfo, TableInfo } from "../../../types/index.js";
import {
  asBoolean,
  asNumber,
  asString,
  isRecord,
} from "../../../utils/type-guards.js";

// ---------------------------------------------------------------------------
// Table type narrowing helpers
// ---------------------------------------------------------------------------

const TABLE_TYPES = new Set<string>([
  "table",
  "view",
  "materialized_view",
  "foreign_table",
  "partitioned_table",
]);

export function isTableType(val: unknown): val is TableInfo["type"] {
  return typeof val === "string" && TABLE_TYPES.has(val);
}

export function toTableType(val: unknown): TableInfo["type"] {
  return isTableType(val) ? val : "table";
}

export function isTableInfo(val: unknown): val is TableInfo {
  return (
    isRecord(val) && typeof val["name"] === "string" && isTableType(val["type"])
  );
}

// ---------------------------------------------------------------------------
// SQL queries for queryDescribeTable
// ---------------------------------------------------------------------------

// [INVARIANT]: Parameter order is [$1=schemaName, $2=tableName] (reversed from the other DESCRIBE_*_SQL constants).
export const DESCRIBE_COLUMNS_SQL = `
            SELECT
                a.attname as name,
                pg_catalog.format_type(a.atttypid, a.atttypmod) as type,
                NOT a.attnotnull as nullable,
                LEFT(pg_get_expr(d.adbin, d.adrelid), 8193) as default_value,
                a.attgenerated != '' as is_generated,
                col_description(a.attrelid, a.attnum) as comment
            FROM pg_catalog.pg_attribute a
            LEFT JOIN pg_catalog.pg_attrdef d ON (a.attrelid, a.attnum) = (d.adrelid, d.adnum)
            WHERE a.attrelid = to_regclass(quote_ident($1) || '.' || quote_ident($2))
              AND a.attnum > 0
              AND NOT a.attisdropped
            ORDER BY a.attnum
        `;

export const DESCRIBE_TABLE_SQL = `
            SELECT
                CASE c.relkind
                    WHEN 'r' THEN 'table'
                    WHEN 'v' THEN 'view'
                    WHEN 'm' THEN 'materialized_view'
                    WHEN 'f' THEN 'foreign_table'
                    WHEN 'p' THEN 'partitioned_table'
                END as type,
                pg_catalog.pg_get_userbyid(c.relowner) as owner,
                CASE WHEN c.reltuples = -1 THEN NULL ELSE c.reltuples END::bigint as row_count,
                COALESCE(s.n_live_tup, 0)::bigint as live_row_estimate,
                (c.reltuples = -1) as stats_stale,
                obj_description(c.oid, 'pg_class') as comment,
                c.relkind = 'p' as is_partitioned,
                LEFT(pg_get_partkeydef(c.oid), 8193) as partition_key
            FROM pg_catalog.pg_class c
            LEFT JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
            WHERE c.relname = $1
              AND n.nspname = $2
              AND c.relkind IN ('r', 'v', 'm', 'f', 'p')
        `;

export const DESCRIBE_INDEXES_SQL = `
            SELECT
                i.relname as name,
                am.amname as type,
                ix.indisunique as is_unique,
                ix.indisprimary as is_primary,
                LEFT(pg_get_indexdef(ix.indexrelid), 8193) as definition,
                array_agg(a.attname ORDER BY x.ordinality) as columns
            FROM pg_index ix
            JOIN pg_class t ON t.oid = ix.indrelid
            JOIN pg_class i ON i.oid = ix.indexrelid
            JOIN pg_namespace n ON n.oid = t.relnamespace
            JOIN pg_am am ON am.oid = i.relam
            CROSS JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS x(attnum, ordinality)
            LEFT JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = x.attnum
            WHERE t.relname = $1 AND n.nspname = $2
            GROUP BY i.relname, am.amname, ix.indisunique, ix.indisprimary, ix.indexrelid
            ORDER BY i.relname
        `;

export const DESCRIBE_CONSTRAINTS_SQL = `
            SELECT
                c.conname as name,
                CASE c.contype
                    WHEN 'p' THEN 'primary_key'
                    WHEN 'c' THEN 'check'
                    WHEN 'u' THEN 'unique'
                    WHEN 'x' THEN 'exclusion'
                END as type,
                LEFT(pg_get_constraintdef(c.oid), 8193) as definition,
                array_agg(a.attname ORDER BY x.ordinality) FILTER (WHERE a.attname IS NOT NULL) as columns
            FROM pg_constraint c
            JOIN pg_class t ON t.oid = c.conrelid
            JOIN pg_namespace n ON n.oid = t.relnamespace
            LEFT JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS x(attnum, ordinality) ON true
            LEFT JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = x.attnum
            WHERE t.relname = $1
              AND n.nspname = $2
              AND c.contype IN ('p', 'c', 'u', 'x')
            GROUP BY c.conname, c.contype, c.oid
            ORDER BY
                CASE c.contype WHEN 'p' THEN 0 WHEN 'u' THEN 1 WHEN 'c' THEN 2 ELSE 3 END,
                c.conname
        `;

export const DESCRIBE_FOREIGN_KEYS_SQL = `
            SELECT
                c.conname as name,
                a.attname as column,
                ref_t.relname as referenced_table,
                ref_n.nspname as referenced_schema,
                ref_a.attname as referenced_column,
                CASE c.confupdtype
                    WHEN 'a' THEN 'NO ACTION'
                    WHEN 'r' THEN 'RESTRICT'
                    WHEN 'c' THEN 'CASCADE'
                    WHEN 'n' THEN 'SET NULL'
                    WHEN 'd' THEN 'SET DEFAULT'
                END as on_update,
                CASE c.confdeltype
                    WHEN 'a' THEN 'NO ACTION'
                    WHEN 'r' THEN 'RESTRICT'
                    WHEN 'c' THEN 'CASCADE'
                    WHEN 'n' THEN 'SET NULL'
                    WHEN 'd' THEN 'SET DEFAULT'
                END as on_delete
            FROM pg_constraint c
            JOIN pg_class t ON t.oid = c.conrelid
            JOIN pg_namespace n ON n.oid = t.relnamespace
            JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(c.conkey)
            JOIN pg_class ref_t ON ref_t.oid = c.confrelid
            JOIN pg_namespace ref_n ON ref_n.oid = ref_t.relnamespace
            JOIN pg_attribute ref_a ON ref_a.attrelid = ref_t.oid AND ref_a.attnum = c.confkey[array_position(c.conkey, a.attnum)]
            WHERE t.relname = $1
              AND n.nspname = $2
              AND c.contype = 'f'
            ORDER BY c.conname
        `;

// ---------------------------------------------------------------------------
// Row-mapping helpers
// ---------------------------------------------------------------------------

function parseForeignKeyRef(
  val: unknown,
): { table: string; schema: string; column: string } | undefined {
  if (!isRecord(val)) return undefined;
  const table = asString(val["table"]);
  const schema = asString(val["schema"]);
  const column = asString(val["column"]);
  if (!table || !schema || !column) return undefined;
  return { table, schema, column };
}

export function mapColumnRow(row: Record<string, unknown>): ColumnInfo {
  const isGenerated = asBoolean(row["is_generated"]);
  const fkRef = parseForeignKeyRef(row["foreign_key"]);
  const nullable = asBoolean(row["nullable"]);

  return {
    name: asString(row["name"]),
    type: asString(row["type"]),
    notNull: !nullable,
    // Omit false/null defaults to reduce payload (default_value and comment kept when non-null).
    ...(row["primary_key"] === true ? { primaryKey: true as const } : {}),
    ...(row["default_value"] != null
      ? { defaultValue: row["default_value"] }
      : {}),
    ...(isGenerated ? { isGenerated: true as const } : {}),
    ...(isGenerated && (row["generated_expression"] ?? row["default_value"]) != null
      ? {
          generatedExpression: asString(
            row["generated_expression"] ?? row["default_value"],
          ),
        }
      : {}),
    ...(row["comment"] != null ? { comment: asString(row["comment"]) } : {}),
    ...(fkRef ? { foreignKey: fkRef } : {}),
  };
}

export interface MappedConstraint {
  name: string;
  type: string;
  definition: string;
  columns: string[];
}

export function mapConstraintRow(
  row: Record<string, unknown>,
  parseColumns: (columns: unknown) => string[],
): MappedConstraint {
  return {
    name: asString(row["name"]),
    type: asString(row["type"]),
    definition: asString(row["definition"]),
    columns: parseColumns(row["columns"]),
  };
}

export function buildNotNullConstraints(
  columns: ColumnInfo[],
): MappedConstraint[] {
  const notNullConstraints: MappedConstraint[] = [];
  for (const col of columns) {
    if (col.notNull === true && col.primaryKey !== true) {
      // Skip primary key columns as they have inherent NOT NULL
      notNullConstraints.push({
        name: `${col.name}_not_null`,
        type: "not_null",
        definition: "NOT NULL",
        columns: [col.name],
      });
    }
  }
  return notNullConstraints;
}

export function mapForeignKeyRow(row: Record<string, unknown>): {
  name: string;
  column: string;
  referencedTable: string;
  referencedSchema: string;
  referencedColumn: string;
  onUpdate: string;
  onDelete: string;
} {
  return {
    name: asString(row["name"]),
    column: asString(row["column"]),
    referencedTable: asString(row["referenced_table"]),
    referencedSchema: asString(row["referenced_schema"]),
    referencedColumn: asString(row["referenced_column"]),
    onUpdate: asString(row["on_update"]),
    onDelete: asString(row["on_delete"]),
  };
}

export function enrichColumnsWithKeys(
  rows: readonly Record<string, unknown>[],
  constraints: readonly MappedConstraint[],
  foreignKeys: readonly {
    column: string;
    referencedTable: string;
    referencedSchema: string;
    referencedColumn: string;
  }[],
): ColumnInfo[] {
  const pkCols = new Set(
    constraints.find((c) => c.type === "primary_key")?.columns ?? [],
  );
  const fkByCol = new Map<
    string,
    { table: string; schema: string; column: string }
  >();
  for (const fk of foreignKeys) {
    if (!fkByCol.has(fk.column)) {
      fkByCol.set(fk.column, {
        table: fk.referencedTable,
        schema: fk.referencedSchema,
        column: fk.referencedColumn,
      });
    }
  }
  return rows.map((row) => {
    const col = mapColumnRow(row);
    const fkRef = col.foreignKey ?? fkByCol.get(col.name);
    return {
      ...col,
      ...(col.primaryKey !== true && pkCols.has(col.name)
        ? { primaryKey: true as const }
        : {}),
      ...(col.foreignKey === undefined && fkRef !== undefined
        ? { foreignKey: fkRef }
        : {}),
    };
  });
}

export function buildTableInfo(
  tableName: string,
  schemaName: string,
  tableRow: Record<string, unknown>,
  columns: ColumnInfo[],
  indexes: NonNullable<TableInfo["indexes"]>,
  constraints: MappedConstraint[],
  foreignKeys: NonNullable<TableInfo["foreignKeys"]>,
): TableInfo {
  const pkConstraint = constraints.find((c) => c.type === "primary_key");
  const primaryKey = pkConstraint?.columns ?? null;
  const rc = tableRow["row_count"];
  const liveEst = asNumber(tableRow["live_row_estimate"]);
  const rowCount = rc !== null && rc !== undefined ? asNumber(rc) : liveEst;

  return {
    name: tableName,
    schema: schemaName,
    type: toTableType(tableRow["type"]),
    ...(tableRow["owner"] != null ? { owner: asString(tableRow["owner"]) } : {}),
    rowCount,
    // Omit null/false defaults to reduce payload
    ...(tableRow["comment"] != null
      ? { comment: asString(tableRow["comment"]) }
      : {}),
    ...(tableRow["is_partitioned"] === true
      ? { isPartitioned: true as const }
      : {}),
    ...(tableRow["partition_key"] != null
      ? { partitionKey: asString(tableRow["partition_key"]) }
      : {}),
    columns,
    primaryKey,
    indexes,
    constraints: [...constraints, ...buildNotNullConstraints(columns)],
    foreignKeys,
  };
}
