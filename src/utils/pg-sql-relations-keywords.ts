/**
 * postgres-mcp - Lexical SQL Relation Extractor Keyword Sets
 *
 * [INVARIANT]: Shared keyword tables for `pg-sql-relations.ts`.
 * `SET` and `VALUES` are intentionally excluded from `FROM_CLAUSE_END_KEYWORDS`
 * because PostgreSQL permits them as table aliases in `FROM` lists.
 */

export const RELATION_PREDECESSORS = new Set([
  "FROM",
  "USING",
  "JOIN",
  "INTO",
  "UPDATE",
  "TABLE",
  "TRUNCATE",
  "COPY",
  "VIEW",
  "LOCK",
  "VACUUM",
  "ANALYZE",
  "ANALYSE",
  "CLUSTER",
  "INHERIT",
  "LIKE",
  "REFERENCES",
]);

export const MULTI_RELATION_CLAUSE_KEYWORDS = new Set([
  "TRUNCATE",
  "TABLE",
  "VIEW",
  "LOCK",
  "VACUUM",
  "ANALYZE",
  "ANALYSE",
]);

export const MAINTENANCE_OPTION_KEYWORDS = new Set([
  "VACUUM",
  "ANALYZE",
  "ANALYSE",
  "CLUSTER",
]);

export const FROM_CLAUSE_END_KEYWORDS = new Set([
  "WHERE",
  "GROUP",
  "ORDER",
  "LIMIT",
  "OFFSET",
  "FETCH",
  "HAVING",
  "WINDOW",
  "UNION",
  "INTERSECT",
  "EXCEPT",
  "RETURNING",
  "FOR",
  "INTO",
  "SELECT",
]);

export const SUBQUERY_OPENERS = new Set(["SELECT", "WITH", "VALUES", "TABLE"]);

export const FROM_SKIP_MODIFIERS = new Set(["ONLY", "LATERAL", "ROWS", "FROM"]);

export const CLAUSE_SKIP_MODIFIERS = new Set([
  "ONLY",
  "IF",
  "EXISTS",
  "NOT",
  "LATERAL",
  "MATERIALIZED",
  "CONCURRENTLY",
  "FULL",
  "FREEZE",
  "VERBOSE",
  "TABLE",
]);

export const MULTI_RELATION_TERMINATORS = new Set([
  "RESTART",
  "CONTINUE",
  "CASCADE",
  "RESTRICT",
]);

export const NON_RELATION_ON_TARGETS = new Set([
  "CONFLICT",
  "COMMIT",
  "DELETE",
  "UPDATE",
  "TRUNCATE",
  "INSERT",
  "SELECT",
  "EACH",
  "DATABASE",
  "SCHEMA",
  "FUNCTION",
  "PROCEDURE",
  "ROUTINE",
  "SEQUENCE",
  "TYPE",
  "DOMAIN",
  "ROLE",
  "EXTENSION",
  "TABLESPACE",
  "SERVER",
  "FOREIGN",
  "LARGE",
  "PARAMETER",
  "COLUMN",
  "ALL",
  "CONSTRAINT",
]);
