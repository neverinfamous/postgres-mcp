/**
 * PostgreSQL Core Tools - CREATE TABLE DDL Builders
 *
 * Column, key, and constraint DDL builders for pg_create_table.
 */

import { ValidationError } from "../../../../types/index.js";
import {
  sanitizeIdentifier,
  sanitizeIdentifiers,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import {
  assertSafeColumnDefault,
  assertSafeColumnType,
  assertSafeSqlFragment,
} from "../../../../utils/pg-sql-fragments.js";

const VALID_FK_ACTIONS = new Set([
  "CASCADE",
  "RESTRICT",
  "SET NULL",
  "SET DEFAULT",
  "NO ACTION",
]);

function normalizeFkAction(action: string, label: string): string {
  const upper = action.trim().replace(/\s+/g, " ").toUpperCase();
  if (!VALID_FK_ACTIONS.has(upper)) {
    throw new ValidationError(
      `Invalid ${label} action "${action}". Allowed: CASCADE, RESTRICT, SET NULL, SET DEFAULT, NO ACTION`,
    );
  }
  return upper;
}

function sanitizeReferenceTable(refTable: string): string {
  if (refTable.includes(".")) {
    const parts = refTable.split(".");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new ValidationError(`Invalid referenced table "${refTable}"`);
    }
    return sanitizeTableName(parts[1], parts[0]);
  }
  return sanitizeIdentifier(refTable);
}

function formatTableConstraintClause(constraint: {
  type: string;
  name?: string | undefined;
  expression?: string | undefined;
  columns?: string[] | undefined;
}): string {
  const constraintName = constraint.name
    ? `CONSTRAINT ${sanitizeIdentifier(constraint.name)} `
    : "";
  if (constraint.type === "check") {
    if (!constraint.expression || constraint.expression.trim() === "") {
      throw new ValidationError(
        "CHECK constraint requires a non-empty 'expression'",
      );
    }
    const safeExpr = assertSafeSqlFragment(
      constraint.expression,
      "constraint expression",
    );
    return `${constraintName}CHECK (${safeExpr})`;
  }
  if (constraint.type === "unique") {
    const uniqueCols =
      constraint.columns && constraint.columns.length > 0
        ? constraint.columns
        : constraint.expression
          ? constraint.expression
              .split(",")
              .map((c) => c.trim())
              .filter((c) => c.length > 0)
          : [];
    if (uniqueCols.length === 0) {
      throw new ValidationError(
        "UNIQUE constraint requires non-empty 'columns' or 'expression'",
      );
    }
    return `${constraintName}UNIQUE (${sanitizeIdentifiers(uniqueCols).join(", ")})`;
  }
  throw new ValidationError(`Unsupported constraint type: ${constraint.type}`);
}

interface CreateTableColumnDefInput {
  name: string;
  type: string;
  primaryKey?: boolean | undefined;
  unique?: boolean | undefined;
  nullable?: boolean | undefined;
  default?: string | undefined;
  check?: string | undefined;
  references?:
    | {
        table: string;
        column: string;
        onDelete?: string | undefined;
        onUpdate?: string | undefined;
      }
    | undefined;
}

function buildSingleColumnDef(
  col: CreateTableColumnDefInput,
  inlinePrimaryKey: boolean,
  pkNameSet: ReadonlySet<string>,
  isCompositePK: boolean,
): string {
  const parts = [
    sanitizeIdentifier(col.name),
    assertSafeColumnType(col.type),
  ];
  if (col.primaryKey && inlinePrimaryKey) parts.push("PRIMARY KEY");
  if (col.unique && (isCompositePK || !pkNameSet.has(col.name))) parts.push("UNIQUE");
  if (col.nullable === false) parts.push("NOT NULL");
  if (col.default !== undefined) {
    parts.push(`DEFAULT ${assertSafeColumnDefault(col.default)}`);
  }
  if (col.check !== undefined) {
    parts.push(`CHECK (${assertSafeSqlFragment(col.check, "column check")})`);
  }
  if (col.references) {
    let ref = `REFERENCES ${sanitizeReferenceTable(col.references.table)}(${sanitizeIdentifier(col.references.column)})`;
    if (col.references.onDelete) {
      ref += ` ON DELETE ${normalizeFkAction(col.references.onDelete, "onDelete")}`;
    }
    if (col.references.onUpdate) {
      ref += ` ON UPDATE ${normalizeFkAction(col.references.onUpdate, "onUpdate")}`;
    }
    parts.push(ref);
  }
  return parts.join(" ");
}

export function buildCreateTableColumnDefs(
  columns: CreateTableColumnDefInput[],
  primaryKey: string[] | undefined,
  constraints:
    | {
        type: string;
        name?: string | undefined;
        expression?: string | undefined;
        columns?: string[] | undefined;
      }[]
    | undefined,
): { columnDefs: string[]; isCompositePK: boolean; pkNames: string[] } {
  const explicitPK = primaryKey && primaryKey.length > 0 ? primaryKey : null;
  const pkColumns = explicitPK
    ? columns.filter((col) => explicitPK.includes(col.name))
    : columns.filter((col) => col.primaryKey === true);
  // [INVARIANT]: Preserve explicit primaryKey order and only flag composite when > 1 column.
  const pkNames = explicitPK ?? pkColumns.map((c) => c.name);
  const pkNameSet = new Set(pkNames);
  const isCompositePK = pkNames.length > 1;
  const inlinePrimaryKey = !isCompositePK && explicitPK === null;

  const columnDefs = columns.map((col) =>
    buildSingleColumnDef(col, inlinePrimaryKey, pkNameSet, isCompositePK),
  );

  if (explicitPK && explicitPK.length > 0) {
    columnDefs.push(
      `PRIMARY KEY (${sanitizeIdentifiers(explicitPK).join(", ")})`,
    );
  } else if (isCompositePK && pkColumns.length > 0) {
    columnDefs.push(
      `PRIMARY KEY (${pkColumns.map((col) => sanitizeIdentifier(col.name)).join(", ")})`,
    );
  }

  for (const constraint of constraints ?? []) {
    columnDefs.push(formatTableConstraintClause(constraint));
  }

  return {
    columnDefs,
    isCompositePK,
    pkNames,
  };
}
