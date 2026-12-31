/**
 * postgres-mcp - Identifier Sanitization Utilities
 *
 * Provides safe handling of PostgreSQL identifiers (table names, column names, schema names)
 * to prevent SQL injection attacks via identifier interpolation.
 *
 * PostgreSQL identifier rules:
 * - Must start with a letter (a-z, A-Z) or underscore (_)
 * - Can contain letters, digits (0-9), underscores, and dollar signs ($)
 * - Maximum length: 63 bytes (NAMEDATALEN - 1)
 * - Case-insensitive unless quoted
 */

import { createHash } from "node:crypto";

/**
 * Regex pattern for valid PostgreSQL identifiers
 * Must start with letter or underscore, followed by letters, digits, underscores, or dollar signs
 */
const IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_$]*$/;

/**
 * Maximum identifier length in PostgreSQL (NAMEDATALEN - 1)
 */
export const MAX_IDENTIFIER_LENGTH = 63;

/**
 * Reserved PostgreSQL keywords that require quoting
 * This is a subset of the most commonly problematic keywords
 */
const RESERVED_KEYWORDS = new Set([
  "all",
  "analyse",
  "analyze",
  "and",
  "any",
  "array",
  "as",
  "asc",
  "asymmetric",
  "both",
  "case",
  "cast",
  "check",
  "collate",
  "column",
  "constraint",
  "create",
  "cross",
  "current_catalog",
  "current_date",
  "current_role",
  "current_schema",
  "current_time",
  "current_timestamp",
  "current_user",
  "default",
  "deferrable",
  "desc",
  "distinct",
  "do",
  "else",
  "end",
  "except",
  "false",
  "fetch",
  "for",
  "foreign",
  "from",
  "full",
  "grant",
  "group",
  "having",
  "in",
  "initially",
  "inner",
  "intersect",
  "into",
  "join",
  "lateral",
  "leading",
  "left",
  "limit",
  "localtime",
  "localtimestamp",
  "natural",
  "not",
  "null",
  "offset",
  "on",
  "only",
  "or",
  "order",
  "outer",
  "placing",
  "primary",
  "references",
  "returning",
  "right",
  "select",
  "session_user",
  "some",
  "symmetric",
  "table",
  "then",
  "to",
  "trailing",
  "true",
  "union",
  "unique",
  "user",
  "using",
  "variadic",
  "when",
  "where",
  "window",
  "with",
]);

export class InvalidIdentifierError extends Error {
  constructor(
    public readonly identifier: string,
    public readonly reason: string,
  ) {
    super(`Invalid identifier "${identifier}": ${reason}`);
    this.name = "InvalidIdentifierError";
  }
}

/**
 * Validate a PostgreSQL identifier
 *
 * @param name - The identifier to validate
 * @throws InvalidIdentifierError if the identifier is invalid
 */
export function validateIdentifier(name: string): void {
  if (!name || typeof name !== "string") {
    throw new InvalidIdentifierError(
      name,
      "Identifier must be a non-empty string",
    );
  }

  if (name.length > MAX_IDENTIFIER_LENGTH) {
    throw new InvalidIdentifierError(
      name,
      `Identifier exceeds maximum length of ${String(MAX_IDENTIFIER_LENGTH)} bytes`,
    );
  }

  const isValidSyntax = IDENTIFIER_PATTERN.test(name);
  if (!isValidSyntax && Buffer.byteLength(name, "utf8") > MAX_IDENTIFIER_LENGTH) {
    throw new InvalidIdentifierError(
      name,
      `Identifier exceeds maximum length of ${String(MAX_IDENTIFIER_LENGTH)} bytes`,
    );
  }

  if (!isValidSyntax) {
    if (name.includes(".")) {
      throw new InvalidIdentifierError(
        name,
        'Schema-qualified names (schema.table) are not supported in this parameter. Use the separate "schema" parameter instead.',
      );
    }
    throw new InvalidIdentifierError(
      name,
      "Identifier contains invalid characters. Must start with a letter or underscore and contain only letters, digits, underscores, or dollar signs",
    );
  }
}

/**
 * Sanitize and quote a PostgreSQL identifier for safe use in SQL queries
 *
 * This function:
 * 1. Validates the identifier against PostgreSQL naming rules
 * 2. Wraps the identifier in double quotes for safe interpolation
 *
 * @param name - The identifier to sanitize
 * @returns The sanitized, double-quoted identifier
 * @throws InvalidIdentifierError if the identifier is invalid
 *
 * @example
 * sanitizeIdentifier('users') // Returns: "users"
 * sanitizeIdentifier('my_table') // Returns: "my_table"
 * sanitizeIdentifier('User"Data') // Throws: InvalidIdentifierError
 */
export function sanitizeIdentifier(name: string): string {
  validateIdentifier(name);

  // validateIdentifier() rejects double-quote characters, so direct quoting is safe.
  return `"${name}"`;
}

/**
 * Check if an identifier needs quoting (reserved keyword, uppercase characters, leading `_`, or `$`)
 *
 * @param name - The identifier to check
 * @returns True if the identifier needs quoting
 */
export function needsQuoting(name: string): boolean {
  validateIdentifier(name);
  const lower = name.toLowerCase();
  if (RESERVED_KEYWORDS.has(lower)) {
    return true;
  }
  if (name !== lower || name.startsWith("_") || name.includes("$")) {
    return true;
  }
  return false;
}

/**
 * Sanitize a schema-qualified table name
 *
 * @param table - The table name
 * @param schema - Optional schema name (omitted when undefined; blank/whitespace-only throws InvalidIdentifierError)
 * @returns The sanitized, fully-qualified table reference
 *
 * @example
 * sanitizeTableName('users') // Returns: "users"
 * sanitizeTableName('users', 'public') // Returns: "public"."users"
 */
export function sanitizeTableName(table: string, schema?: string): string {
  const sanitizedTable = sanitizeIdentifier(table);

  if (schema !== undefined) {
    const sanitizedSchema = sanitizeIdentifier(schema);
    return `${sanitizedSchema}.${sanitizedTable}`;
  }

  return sanitizedTable;
}

/**
 * Sanitize a column reference with optional table qualifier
 *
 * @param column - The column name
 * @param table - Optional table name or alias
 * @returns The sanitized column reference
 *
 * @example
 * sanitizeColumnRef('id') // Returns: "id"
 * sanitizeColumnRef('id', 'users') // Returns: "users"."id"
 */
export function sanitizeColumnRef(column: string, table?: string): string {
  const sanitizedColumn = sanitizeIdentifier(column);

  if (table !== undefined) {
    const sanitizedTable = sanitizeIdentifier(table);
    return `${sanitizedTable}.${sanitizedColumn}`;
  }

  return sanitizedColumn;
}

export function sanitizeIdentifiers(names: string[]): string[] {
  return names.map(sanitizeIdentifier);
}

/**
 * Create a safe column list for SELECT statements
 *
 * @param columns - Array of column names
 * @returns Comma-separated list of sanitized column names
 *
 * @example
 * createColumnList(['id', 'name', 'email']) // Returns: "id", "name", "email"
 */
export function createColumnList(columns: string[]): string {
  return sanitizeIdentifiers(columns).join(", ");
}

export function sanitizeIndexName(name: string): string {
  return sanitizeIdentifier(name);
}

/**
 * Generate a safe default index name from table and column names
 *
 * @param table - The table name
 * @param columns - The column name(s)
 * @param prefix - Optional prefix (default: 'idx')
 * @returns A sanitized index name
 */
export function generateIndexName(
  table: string,
  columns: string | string[],
  prefix = "idx",
): string {
  const columnPart = Array.isArray(columns) ? columns.join("_") : columns;
  const name = `${prefix}_${table}_${columnPart}`;
  return sanitizeIdentifier(truncateUtf8Bytes(name, MAX_IDENTIFIER_LENGTH));
}

/**
 * Quote an identifier validated against `IDENTIFIER_PATTERN` and `MAX_IDENTIFIER_LENGTH`.
 */
export function quoteIdentifier(name: string): string {
  return sanitizeIdentifier(name);
}

/**
 * Safely double-quote a PostgreSQL catalog-sourced identifier (escaping `"` as `""`),
 * rejecting empty strings, null bytes, and >63-byte identifiers.
 */
export function quoteCatalogIdentifier(name: string): string {
  if (!name || name.includes("\x00")) {
    throw new InvalidIdentifierError(
      name,
      "Catalog identifier must be a non-empty string without null bytes",
    );
  }
  if (
    name.length > MAX_IDENTIFIER_LENGTH ||
    (!IDENTIFIER_PATTERN.test(name) &&
      Buffer.byteLength(name, "utf8") > MAX_IDENTIFIER_LENGTH)
  ) {
    throw new InvalidIdentifierError(
      name,
      `Identifier exceeds maximum length of ${String(MAX_IDENTIFIER_LENGTH)} bytes`,
    );
  }
  return `"${name.replace(/"/g, '""')}"`;
}

export function truncateUtf8Bytes(input: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(input, "utf8") <= maxBytes) return input;
  let result = "";
  let bytes = 0;
  for (const ch of input) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    result += ch;
    bytes += chBytes;
  }
  return result;
}

// [INVARIANT]: Appends an 8-hex SHA-256 suffix when truncating past PostgreSQL's 63-byte NAMEDATALEN - 1 limit to avoid collisions.
export function truncatePgIdentifier(raw: string): string {
  if (Buffer.byteLength(raw, "utf8") <= MAX_IDENTIFIER_LENGTH) {
    return raw;
  }
  const hashSuffix = `_${createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 8)}`;
  const prefix = truncateUtf8Bytes(
    raw,
    MAX_IDENTIFIER_LENGTH - Buffer.byteLength(hashSuffix, "utf8"),
  );
  return `${prefix}${hashSuffix}`;
}

/**
 * Produce a collision-free catalog index name bounded to PostgreSQL's 63-byte
 * `NAMEDATALEN - 1` limit without splitting UTF-8 code points or surrogate pairs.
 */
export function makeBoundedCatalogIndexName(
  baseName: string,
  existingNames: ReadonlySet<string>,
): string {
  let candidate = truncateUtf8Bytes(baseName, MAX_IDENTIFIER_LENGTH);
  let suffix = 1;
  while (existingNames.has(candidate)) {
    const suffixPart = `_${String(suffix)}`;
    const prefix = truncateUtf8Bytes(
      baseName,
      MAX_IDENTIFIER_LENGTH - Buffer.byteLength(suffixPart, "utf8"),
    );
    candidate = `${prefix}${suffixPart}`;
    suffix++;
  }
  return candidate;
}
