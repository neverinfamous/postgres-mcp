/**
 * postgres-mcp - OAuth Scopes
 *
 * Scope definitions and utilities for PostgreSQL MCP OAuth 2.1.
 */

import type { ToolGroup } from "../types/index.js";

// =============================================================================
// Scope Definitions
// =============================================================================

/**
 * Standard OAuth scopes for postgres-mcp
 */
export const SCOPES = {
  /** Read-only access to all databases */
  READ: "read",

  /** Read and write access to all databases */
  WRITE: "write",

  /** Administrative access (VACUUM, ANALYZE, etc.) */
  ADMIN: "admin",

  /** Full access to all operations */
  FULL: "full",
} as const;

export type StandardScope = (typeof SCOPES)[keyof typeof SCOPES];

/**
 * All 4 static standard scopes (read, write, admin, full).
 * Dynamic pattern scopes (db:{name}, schema:{name}, table:{schema}:{table}) are validated via SCOPE_PATTERNS.
 */
export const ALL_SCOPES = [
  SCOPES.READ,
  SCOPES.WRITE,
  SCOPES.ADMIN,
  SCOPES.FULL,
  // Pattern scopes: db:{name}, schema:{name}, table:{schema}:{table}
] as const;

/**
 * Base scopes supported by the server (without dynamic patterns)
 */
export const BASE_SCOPES = ["read", "write", "admin", "full"] as const;

/**
 * Regex patterns for validating dynamic scope strings
 */
export const SCOPE_PATTERNS = {
  /** Database-specific access pattern: db:{name} */
  DATABASE: /^db:([a-zA-Z0-9_$-]+)$/,
  /** Schema-specific access pattern: schema:{name} */
  SCHEMA: /^schema:([a-zA-Z0-9_$-]+)$/,
  /** Table-specific access pattern: table:{schema}:{table} */
  TABLE: /^table:([a-zA-Z0-9_$-]+):([a-zA-Z0-9_$-]+)$/,
} as const;

// =============================================================================
// Tool Group to Scope Mapping
// =============================================================================

/**
 * Map PostgreSQL tool groups to required minimum scopes
 */
export const TOOL_GROUP_SCOPES: Record<ToolGroup, StandardScope> = {
  // Core database operations
  core: SCOPES.READ,
  transactions: SCOPES.WRITE,
  jsonb: SCOPES.READ,
  text: SCOPES.READ,
  stats: SCOPES.READ,

  // Performance and monitoring
  performance: SCOPES.READ,
  monitoring: SCOPES.READ,

  // Administrative operations
  admin: SCOPES.ADMIN,
  backup: SCOPES.ADMIN,
  schema: SCOPES.READ,
  partitioning: SCOPES.ADMIN,

  // Extensions
  vector: SCOPES.READ,
  postgis: SCOPES.READ,
  cron: SCOPES.ADMIN,
  partman: SCOPES.ADMIN,
  kcache: SCOPES.READ,
  citext: SCOPES.READ,
  ltree: SCOPES.READ,
  pgcrypto: SCOPES.READ,

  // Introspection (read-only analysis tools)
  introspection: SCOPES.READ,

  // Migration tracking (write operations)
  migration: SCOPES.WRITE,

  // Security auditing and monitoring
  security: SCOPES.READ,

  // Role management (admin-level DBA operations)
  roles: SCOPES.ADMIN,

  // Document Store (read base, write overrides for mutations)
  docstore: SCOPES.READ,

  // Replication & Ecosystem integrations (read base, admin overrides for mutations)
  replication: SCOPES.READ,
  pgbouncer: SCOPES.READ,
  patroni: SCOPES.READ,
  pgbackrest: SCOPES.READ,

  // Code Mode (requires admin - can execute arbitrary operations)
  codemode: SCOPES.ADMIN,
};

/**
 * Per-tool scope overrides.
 *
 * Overrides adjust individual tools above or below their group default
 * (e.g. lowering read-only migration/backup/roles tools to `read` while
 * raising mutating/destructive tools), with monotonic annotation floors
 * enforced in `scope-map.ts`.
 */
export const TOOL_SCOPE_OVERRIDES: Partial<Record<string, StandardScope>> = {
  // Core group — write operations
  pg_write_query: SCOPES.WRITE,
  pg_create_table: SCOPES.WRITE,
  pg_create_index: SCOPES.WRITE,
  pg_upsert: SCOPES.WRITE,
  pg_batch_insert: SCOPES.WRITE,
  pg_enable_versioning: SCOPES.WRITE,
  pg_conditional_update: SCOPES.WRITE,

  // Core group — destructive operations
  pg_drop_table: SCOPES.ADMIN,
  pg_drop_index: SCOPES.ADMIN,
  pg_truncate: SCOPES.ADMIN,
  pg_disable_versioning: SCOPES.ADMIN,

  // Schema group — write & destructive DDL operations
  pg_create_schema: SCOPES.WRITE,
  pg_drop_schema: SCOPES.ADMIN,
  pg_create_view: SCOPES.WRITE,
  pg_drop_view: SCOPES.ADMIN,
  pg_create_sequence: SCOPES.WRITE,
  pg_drop_sequence: SCOPES.ADMIN,

  // JSONB group — mutating operations
  pg_jsonb_set: SCOPES.WRITE,
  pg_jsonb_insert: SCOPES.WRITE,
  pg_jsonb_delete: SCOPES.WRITE,
  pg_jsonb_strip_nulls: SCOPES.WRITE,

  // Text group — index creation
  pg_create_fts_index: SCOPES.WRITE,

  // Vector group — extension & write operations
  pg_vector_create_extension: SCOPES.ADMIN,
  pg_vector_add_column: SCOPES.WRITE,
  pg_vector_insert: SCOPES.WRITE,
  pg_vector_batch_insert: SCOPES.WRITE,
  pg_vector_create_index: SCOPES.WRITE,

  // PostGIS group — extension & write operations
  pg_postgis_create_extension: SCOPES.ADMIN,
  pg_geometry_column: SCOPES.WRITE,
  pg_spatial_index: SCOPES.WRITE,

  // Citext / Ltree / Pgcrypto / Kcache extension & mutating tools
  pg_citext_create_extension: SCOPES.ADMIN,
  pg_citext_convert_column: SCOPES.WRITE,
  pg_ltree_create_extension: SCOPES.ADMIN,
  pg_ltree_convert_column: SCOPES.WRITE,
  pg_ltree_create_index: SCOPES.WRITE,
  pg_pgcrypto_create_extension: SCOPES.ADMIN,
  pg_kcache_create_extension: SCOPES.ADMIN,
  pg_kcache_reset: SCOPES.ADMIN,

  // Migration group — arbitrary SQL apply/rollback require admin; read queries require read
  pg_migration_apply: SCOPES.ADMIN,
  pg_migration_rollback: SCOPES.ADMIN,
  pg_migration_history: SCOPES.READ,
  pg_migration_status: SCOPES.READ,

  // Backup group — read-only export/audit tools (group default is admin)
  pg_copy_export: SCOPES.READ,
  pg_audit_list_backups: SCOPES.READ,
  pg_audit_diff_backup: SCOPES.READ,

  // Security group — admin-level tools
  pg_security_encryption_status: SCOPES.ADMIN,
  pg_security_user_privileges: SCOPES.ADMIN,
  pg_security_audit: SCOPES.ADMIN,
  pg_security_firewall_rules: SCOPES.ADMIN,
  pg_security_firewall_status: SCOPES.ADMIN,
  pg_security_ssl_status: SCOPES.ADMIN,

  // Roles group — read-only inspection tools
  pg_role_list: SCOPES.READ,
  pg_role_grants: SCOPES.READ,
  pg_role_attributes: SCOPES.READ,
  pg_user_roles: SCOPES.READ,
  pg_role_rls_policies: SCOPES.READ,

  // Docstore group — write/destructive operations
  pg_doc_create_collection: SCOPES.WRITE,
  pg_doc_drop_collection: SCOPES.ADMIN,
  pg_doc_add: SCOPES.WRITE,
  pg_doc_modify: SCOPES.WRITE,
  pg_doc_remove: SCOPES.ADMIN,
  pg_doc_create_index: SCOPES.WRITE,

  // PgBouncer group — admin control commands
  pg_bouncer_reload: SCOPES.ADMIN,
  pg_bouncer_pause: SCOPES.ADMIN,
  pg_bouncer_resume: SCOPES.ADMIN,
  pg_bouncer_reconnect: SCOPES.ADMIN,

  // Patroni group — HA cluster control commands
  pg_patroni_switchover: SCOPES.ADMIN,
  pg_patroni_failover: SCOPES.ADMIN,
  pg_patroni_reinitialize: SCOPES.ADMIN,
  pg_patroni_pause: SCOPES.ADMIN,
  pg_patroni_resume: SCOPES.ADMIN,

  // pgBackRest group — backup lifecycle & PITR restore
  pg_backrest_backup: SCOPES.ADMIN,
  pg_backrest_expire: SCOPES.ADMIN,
  pg_backrest_stanza_create: SCOPES.ADMIN,
  pg_backrest_stanza_upgrade: SCOPES.ADMIN,
  pg_backrest_restore: SCOPES.ADMIN,
};

// =============================================================================
// Scope Utilities
// =============================================================================

/**
 * Parse scope string into array
 */
export function parseScopes(scopeString: string | undefined): string[] {
  if (!scopeString) return [];
  return scopeString.split(" ").filter((s) => s.length > 0);
}

/**
 * Check if granted scopes include the required scope
 */
export function hasScope(
  grantedScopes: string[],
  requiredScope: string,
): boolean {
  // Full scope grants everything
  if (grantedScopes.includes(SCOPES.FULL)) {
    return true;
  }

  // Direct match
  if (grantedScopes.includes(requiredScope)) {
    return true;
  }

  // Admin scope includes write and read
  if (requiredScope === SCOPES.READ || requiredScope === SCOPES.WRITE) {
    if (grantedScopes.includes(SCOPES.ADMIN)) {
      return true;
    }
  }

  // Write scope includes read
  if (requiredScope === SCOPES.READ) {
    if (grantedScopes.includes(SCOPES.WRITE)) {
      return true;
    }
  }

  return false;
}

/**
 * Check if granted scopes include any of the required scopes
 */
export function hasAnyScope(
  grantedScopes: string[],
  requiredScopes: string[],
): boolean {
  return requiredScopes.some((scope) => hasScope(grantedScopes, scope));
}

/**
 * Check if granted scopes include all of the required scopes
 */
export function hasAllScopes(
  grantedScopes: string[],
  requiredScopes: string[],
): boolean {
  return requiredScopes.every((scope) => hasScope(grantedScopes, scope));
}

/**
 * Get the required scope for a tool group
 */
export function getScopeForToolGroup(group: ToolGroup): StandardScope {
  return TOOL_GROUP_SCOPES[group] ?? SCOPES.READ;
}

/**
 * Check if database-specific scope matches
 */
export function hasDatabaseScope(
  grantedScopes: string[],
  database: string,
): boolean {
  // Full or admin grants all databases
  if (
    grantedScopes.includes(SCOPES.FULL) ||
    grantedScopes.includes(SCOPES.ADMIN)
  ) {
    return true;
  }

  // Check for db:{name} pattern
  const dbScope = `db:${database}`;
  return grantedScopes.includes(dbScope);
}

/**
 * Check if schema-specific scope matches
 */
export function hasSchemaScope(
  grantedScopes: string[],
  schema: string,
): boolean {
  // Full or admin grants all schemas
  if (
    grantedScopes.includes(SCOPES.FULL) ||
    grantedScopes.includes(SCOPES.ADMIN)
  ) {
    return true;
  }

  // Check for schema:{name} pattern
  const schemaScope = `schema:${schema}`;
  return grantedScopes.includes(schemaScope);
}

/**
 * Check if table-specific scope matches
 */
export function hasTableScope(
  grantedScopes: string[],
  schema: string,
  table: string,
): boolean {
  // Full or admin grants all tables
  if (
    grantedScopes.includes(SCOPES.FULL) ||
    grantedScopes.includes(SCOPES.ADMIN)
  ) {
    return true;
  }

  // Check for schema:{name} scope (grants access to all tables in schema)
  if (hasSchemaScope(grantedScopes, schema)) {
    return true;
  }

  // Check for table:{schema}:{table} pattern
  const tableScope = `table:${schema}:${table}`;
  return grantedScopes.includes(tableScope);
}

/**
 * Get scope display name
 */
export function getScopeDisplayName(scope: string): string {
  switch (scope) {
    case SCOPES.READ:
      return "Read Only";
    case SCOPES.WRITE:
      return "Read/Write";
    case SCOPES.ADMIN:
      return "Administrative";
    case SCOPES.FULL:
      return "Full Access";
    default:
      if (scope.startsWith("db:")) {
        return `Database: ${scope.slice(3)}`;
      }
      if (scope.startsWith("schema:")) {
        return `Schema: ${scope.slice(7)}`;
      }
      if (scope.startsWith("table:")) {
        return `Table: ${scope.slice(6)}`;
      }
      return scope;
  }
}
