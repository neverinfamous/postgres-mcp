/**
 * PostgreSQL Statistics Tools - Column Validation
 *
 * Shared validator for numeric column requirements.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import { ValidationError } from "../../../../types/errors.js";
import { validateIdentifier } from "../../../../utils/identifiers.js";
import { asString } from "../../../../utils/type-guards.js";

/**
 * Numeric types supported by PostgreSQL statistical functions.
 */
const NUMERIC_TYPES = [
  "integer",
  "bigint",
  "smallint",
  "numeric",
  "decimal",
  "real",
  "double precision",
  "money",
];

/**
 * Validate that a table exists and a column is numeric.
 * Throws user-friendly error messages for missing table/column.
 */
export async function validateNumericColumn(
  adapter: PostgresAdapter,
  table: string,
  column: string,
  schema: string,
): Promise<void> {
  validateIdentifier(schema);
  validateIdentifier(table);
  validateIdentifier(column);
  const typeCheckQuery = `
    SELECT data_type
    FROM information_schema.columns
    WHERE table_schema = $1
    AND table_name = $2
    AND column_name = $3
  `;
  const typeResult = await adapter.executeQuery(typeCheckQuery, [
    schema,
    table,
    column,
  ]);
  const typeRow = typeResult.rows?.[0];

  if (!typeRow) {
    // Check if table exists
    const tableCheckQuery = `
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = $1 AND table_name = $2
    `;
    const tableResult = await adapter.executeQuery(tableCheckQuery, [
      schema,
      table,
    ]);
    if (tableResult.rows?.length === 0) {
      throw new ValidationError(`Table "${schema}.${table}" does not exist`);
    }
    throw new ValidationError(`Column "${column}" does not exist`);
  }

  const dataType = asString(typeRow["data_type"]);
  if (!NUMERIC_TYPES.includes(dataType)) {
    throw new ValidationError(
      `Column "${column}" is type "${dataType}" but must be a numeric type for statistical analysis`,
    );
  }
}
