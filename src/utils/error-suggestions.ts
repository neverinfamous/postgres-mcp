/**
 * Error Suggestions
 *
 * Pattern-based suggestions for common errors. Maps error message patterns
 * to actionable user-facing suggestions. Used by PostgresMcpError constructor
 * for auto-refinement of generic error codes and suggestion auto-detection.
 *
 * Complements error-parser.ts (PG-specific error code mapping) by handling
 * generic message patterns that don't have PG error codes attached.
 */

import { ErrorCategory } from "../types/error-types.js";

/**
 * Pattern-based suggestions for common errors.
 * [INVARIANT]: Evaluated top-to-bottom (first match wins); specific rules (e.g., `JOB_NAME_CONFLICT`, `(?<!of )relation` before `COLUMN_NOT_FOUND`) must precede broad fallbacks like `/already exists/i`.
 */
const ERROR_SUGGESTIONS: {
  pattern: RegExp;
  suggestion: string;
  category?: ErrorCategory | undefined;
  /** Specific error code override for generic REFINABLE_CODES on PostgresMcpError */
  code?: string | undefined;
}[] = [
  // Validation errors
  {
    pattern: /invalid (latitude|longitude)/i,
    suggestion: "Check the input parameters match the expected schema.",
    category: ErrorCategory.VALIDATION,
    code: "VALIDATION_ERROR",
  },
  {
    pattern: /invalid table name/i,
    suggestion:
      "Table names must follow PostgreSQL identifier rules: start with a letter or underscore, contain only alphanumeric characters, underscores, or dollar signs ($).",
    category: ErrorCategory.VALIDATION,
  },
  {
    pattern: /invalid input syntax for type/i,
    suggestion: "The provided value is not valid for the assigned column type.",
    category: ErrorCategory.VALIDATION,
    code: "VALIDATION_ERROR",
  },
  {
    pattern: /invalid column name/i,
    suggestion:
      "Column names must follow PostgreSQL identifier rules: start with a letter or underscore, contain only alphanumeric characters, underscores, or dollar signs ($).",
    category: ErrorCategory.VALIDATION,
  },
  {
    pattern: /invalid (view|index|schema|sequence) name/i,
    suggestion:
      "Names must follow PostgreSQL identifier rules: start with a letter or underscore, contain only alphanumeric characters, underscores, or dollar signs ($).",
    category: ErrorCategory.VALIDATION,
  },
  {
    pattern: /invalid name syntax/i,
    suggestion:
      "Check that the identifier name follows proper syntax and does not contain unauthorized characters or empty strings.",
    category: ErrorCategory.VALIDATION,
    code: "INVALID_IDENTIFIER",
  },
  {
    pattern: /has reached its limit/i,
    suggestion:
      "Sequence limit reached. Alter the sequence to change limits or enable cycle.",
    category: ErrorCategory.VALIDATION,
    code: "VALIDATION_ERROR",
  },

  {
    pattern: /numeric field overflow/i,
    suggestion:
      "A statistical calculation overflowed, often due to an undefined algebraic operation (e.g., executing regression on a single row).",
    category: ErrorCategory.QUERY,
    code: "CALCULATION_ERROR",
  },
  {
    pattern: /(not a text-based type|requires a text-based column)/i,
    suggestion:
      "This operation requires a text-based column originally. Alter the column type manually first if converting from numeric/boolean.",
    category: ErrorCategory.VALIDATION,
    code: "COLUMN_TYPE_MISMATCH",
  },
  {
    pattern: /vector dimensions must match/i,
    suggestion:
      "All vectors in comparison must have the same number of dimensions.",
    category: ErrorCategory.VALIDATION,
    code: "DIMENSION_MISMATCH",
  },
  {
    pattern: /Invalid cron schedule/i,
    suggestion: "Use a valid cron schedule expression (e.g. '0 0 * * *').",
    category: ErrorCategory.VALIDATION,
    code: "VALIDATION_ERROR",
  },
  {
    pattern: /is already managed by pg_partman/i,
    suggestion:
      "Use pg_partman_show_config to view existing configuration, or pg_partman_undo_partition to recreate.",
    category: ErrorCategory.VALIDATION,
    code: "PARTITION_ALREADY_MANAGED",
  },
  {
    pattern: /^Missing required parameters:/i,
    suggestion: "Provide all required parameters in your request.",
    category: ErrorCategory.VALIDATION,
  },
  {
    pattern: /A job with name '.*' already exists/i,
    suggestion:
      "Job names must be unique. Use pg_cron_list_jobs to find existing jobs before scheduling.",
    category: ErrorCategory.VALIDATION,
    code: "JOB_NAME_CONFLICT",
  },

  {
    pattern:
      /(unrecognized configuration parameter|invalid value for parameter)/i,
    suggestion:
      "Verify the configuration parameter name and value. Use pg_show_settings to see available parameters.",
    category: ErrorCategory.VALIDATION,
    code: "VALIDATION_ERROR",
  },

  // Resource errors — specific codes for table/column not found
  {
    pattern: /(?<!of )relation ".*" does not exist/i,
    suggestion:
      "Table or view does not exist. Run pg_list_tables to see available tables.",
    category: ErrorCategory.RESOURCE,
    code: "TABLE_NOT_FOUND",
  },
  {
    pattern: /table (?:or view )?['"].*['"] not found/i,
    suggestion:
      "Table or view does not exist. Run pg_list_tables to see available tables.",
    category: ErrorCategory.RESOURCE,
    code: "TABLE_NOT_FOUND",
  },
  {
    pattern: /table ['"].*['"] does not exist/i,
    suggestion: "Table not found. Run pg_list_tables to see available tables.",
    category: ErrorCategory.RESOURCE,
    code: "TABLE_NOT_FOUND",
  },
  {
    pattern: /object ['"].*['"] not found/i,
    suggestion:
      "Object not found. Use pg_list_objects to discover database objects.",
    category: ErrorCategory.RESOURCE,
    code: "OBJECT_NOT_FOUND",
  },
  {
    pattern: /Job .* not found/i,
    suggestion: "Job not found. Use pg_cron_list_jobs to see available jobs.",
    category: ErrorCategory.RESOURCE,
    code: "JOB_NOT_FOUND",
  },
  {
    pattern: /column ["'].*["'] (does not exist|not found)/i,
    suggestion:
      "Column not found. Use pg_describe_table to see available columns.",
    category: ErrorCategory.RESOURCE,
    code: "COLUMN_NOT_FOUND",
  },
  {
    pattern: /schema ["'].*["'] does not exist/i,
    suggestion:
      "Schema not found. Use pg_list_schemas to see available schemas.",
    category: ErrorCategory.RESOURCE,
    code: "SCHEMA_NOT_FOUND",
  },
  {
    pattern: /index ["'].*["'] (?:does not exist|not found)/i,
    suggestion: "Index not found. Use pg_get_indexes to see available indexes.",
    category: ErrorCategory.RESOURCE,
    code: "INDEX_NOT_FOUND",
  },
  {
    pattern: /an index is required for clustering/i,
    suggestion:
      "An index is required for clustering. Provide an 'index' name, or cluster a table that was previously clustered.",
    category: ErrorCategory.VALIDATION,
    code: "VALIDATION_ERROR",
  },
  {
    pattern: /database ".*" does not exist/i,
    suggestion:
      "Database not found. Verify the database name or omit the parameter to use the current database.",
    category: ErrorCategory.RESOURCE,
    code: "DATABASE_NOT_FOUND",
  },
  {
    pattern: /wrong key or corrupt data/i,
    suggestion:
      "Decryption failed. Ensure the correct passphrase and cipher algorithm are used.",
    category: ErrorCategory.VALIDATION,
    code: "DECRYPTION_FAILED",
  },
  {
    pattern: /snapshot not found:/i,
    suggestion:
      "The specified backup snapshot file does not exist or has been deleted.",
    category: ErrorCategory.RESOURCE,
    code: "RESOURCE_NOT_FOUND",
  },
  {
    pattern: /(?:invalid symbol.*decoding base64 sequence|invalid base64)/i,
    suggestion:
      "Decryption failed. The provided text is not a valid base64 encoded string.",
    category: ErrorCategory.VALIDATION,
    code: "INVALID_BASE64",
  },

  {
    pattern: /already exists/i,
    suggestion:
      "The specified object already exists. Use IF NOT EXISTS or verify object name.",
    category: ErrorCategory.VALIDATION,
    code: "OBJECT_ALREADY_EXISTS",
  },

  // Query errors
  {
    pattern: /cannot drop columns from view/i,
    suggestion:
      "Cannot drop columns from an existing view. Use pg_drop_view to drop it first, or use pg_create_view with orReplace: true.",
    category: ErrorCategory.VALIDATION,
    code: "VIEW_COLUMN_DROP",
  },
  {
    pattern: /syntax error/i,
    suggestion:
      "Check SQL syntax. Common issues: missing quotes, commas, parentheses, or reserved word conflicts.",
    category: ErrorCategory.QUERY,
  },
  {
    pattern: /unique constraint/i,
    suggestion:
      "A row with this value already exists. Use pg_upsert for insert-or-update behavior.",
    category: ErrorCategory.QUERY,
  },
  {
    pattern: /duplicate key/i,
    suggestion:
      "A row with this key already exists. Use pg_upsert for insert-or-update behavior.",
    category: ErrorCategory.QUERY,
  },
  {
    pattern: /foreign key constraint/i,
    suggestion:
      "The referenced row does not exist. Ensure the parent record exists before inserting.",
    category: ErrorCategory.QUERY,
  },
  {
    pattern: /not-null constraint/i,
    suggestion:
      "A required column is missing a value. Provide a value or set a default.",
    category: ErrorCategory.QUERY,
  },
  {
    pattern: /check constraint/i,
    suggestion:
      "The value does not meet the column's check constraint requirements.",
    category: ErrorCategory.QUERY,
  },
  {
    pattern: /current transaction is aborted/i,
    suggestion:
      "Use pg_transaction_rollback to end the aborted transaction, or pg_transaction_rollback_to to recover to a savepoint.",
    category: ErrorCategory.QUERY,
    code: "TRANSACTION_CONFLICT",
  },

  // Connection errors
  {
    pattern: /not connected/i,
    suggestion:
      "Database connection not established. Ensure the database is configured and connected.",
    category: ErrorCategory.CONNECTION,
  },
  {
    pattern: /connection refused/i,
    suggestion:
      "PostgreSQL server is not accepting connections. Verify the host, port, and that the server is running.",
    category: ErrorCategory.CONNECTION,
  },
  {
    pattern: /too many connections/i,
    suggestion:
      "Connection limit reached. Close unused connections or increase max_connections in postgresql.conf.",
    category: ErrorCategory.CONNECTION,
  },
  {
    pattern: /connection terminated/i,
    suggestion:
      "Database connection was closed unexpectedly. This may indicate a server restart or timeout.",
    category: ErrorCategory.CONNECTION,
  },

  // Permission errors
  {
    pattern: /permission denied/i,
    suggestion:
      "Insufficient privileges. Check the user's permissions on the target database object.",
    category: ErrorCategory.PERMISSION,
  },

  // Extension errors
  {
    pattern: /extension ".*" is not available/i,
    suggestion:
      "Extension is not installed on this PostgreSQL server. Contact your database administrator.",
    category: ErrorCategory.CONFIGURATION,
    code: "EXTENSION_MISSING",
  },

  // Codemode errors
  {
    pattern: /code validation failed/i,
    suggestion:
      "Check for blocked patterns: require(), process., eval(), Function(), import(). Use pg.* API instead.",
    category: ErrorCategory.VALIDATION,
  },
  {
    pattern: /rate limit exceeded/i,
    suggestion:
      "Wait before retrying. Combine multiple operations into fewer pg_execute_code calls.",
    category: ErrorCategory.RATE_LIMIT,
    code: "RATE_LIMIT_ERROR",
  },
  {
    pattern:
      /(?:execution timed out|canceling statement due to (?:statement|lock) timeout)/i,
    suggestion:
      "Reduce query/code complexity or increase timeout (max 30s). Break into smaller operations.",
    category: ErrorCategory.TIMEOUT,
    code: "TIMEOUT_ERROR",
  },
  {
    pattern:
      /(?:could not serialize access due to|deadlock detected|version conflict: expected version)/i,
    suggestion:
      "Concurrent modification detected. Re-read the current state and retry the transaction or update.",
    category: ErrorCategory.CONFLICT,
    code: "CONFLICT_ERROR",
  },
  {
    pattern: /sandbox.*not initialized/i,
    suggestion: "Internal sandbox error. Retry the operation.",
    category: ErrorCategory.INTERNAL,
  },
];

/**
 * Find a suggestion for an error message
 */
export function findSuggestion(message: string): {
  suggestion: string;
  category?: ErrorCategory | undefined;
  code?: string | undefined;
} | null {
  for (const entry of ERROR_SUGGESTIONS) {
    if (entry.pattern.test(message)) {
      return {
        suggestion: entry.suggestion,
        category: entry.category,
        code: entry.code,
      };
    }
  }
  return null;
}
