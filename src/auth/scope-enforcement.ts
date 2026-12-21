/**
 * postgres-mcp - Execution-Time Granular Scope Enforcement
 *
 * [BOUNDARY]: Enforces both standard (`read` < `write` < `admin` < `full`) and
 * resource-granular (`db:{name}`, `schema:{name}`, `table:{schema}:{table}`) OAuth 2.1
 * scopes across direct MCP tool invocations, Code Mode `pg.*` calls, resources, and prompts.
 */

import type { ToolDefinition } from "../types/index.js";
import { InsufficientScopeError, TokenMissingError } from "./errors.js";
import type { AuthenticatedContext } from "./transport-agnostic.js";
import {
  hasDatabaseScope,
  hasSchemaScope,
  hasScope,
  hasTableScope,
  SCOPE_PATTERNS,
  SCOPES,
} from "./scopes.js";
import { getRequiredScope, resolveToolRequiredScope } from "./scope-map.js";
import { extractSqlRelations } from "../utils/pg-sql-classifier.js";
import { isRecord } from "../utils/type-guards.js";

interface ScopedTarget {
  readonly schema: string;
  readonly table?: string;
}

const TABLE_ARG_KEYS = [
  "table",
  "tableName",
  "parent",
  "partition",
  "collection",
] as const;

const SCHEMA_TOOLS_USING_NAME = new Set([
  "pg_create_schema",
  "pg_drop_schema",
]);

const NON_RELATION_NAME_TOOLS = new Set([
  "pg_role_create",
  "pg_role_drop",
  "pg_role_attributes",
  "pg_role_grants",
  "pg_role_set",
  "pg_cron_schedule",
  "pg_cron_schedule_in_database",
  "pg_cron_unschedule",
  "pg_cron_alter_job",
  "pg_transaction_savepoint",
  "pg_transaction_release",
  "pg_transaction_rollback_to",
  "pg_set_config",
  "pg_show_settings",
  "pg_create_index",
  "pg_vector_create_index",
  "pg_doc_create_index",
  "pg_spatial_index",
  "pg_create_fts_index",
  "pg_table_sizes",
  "pg_performance_baseline",
]);

const SQL_ARG_KEYS = [
  "sql",
  "query",
  "query1",
  "query2",
  "sql1",
  "sql2",
  "sqlA",
  "sqlB",
  "queryA",
  "queryB",
  "definition",
] as const;

const SQL_FRAGMENT_ARG_KEYS = [
  "where",
  "condition",
  "filter",
  "having",
] as const;

const RELATION_NAME_ALIASES = [
  "name",
  "object",
  "objectName",
  "viewName",
  "view",
  "sequenceName",
  "sequence",
] as const;

const SCHEMA_NAME_ALIASES = ["name", "schemaName", "schema"] as const;

function splitQualifiedRelation(
  rawTable: string,
  defaultSchema: string,
): ScopedTarget {
  const clean = rawTable.replace(/"/g, "").trim();
  const dotIdx = clean.indexOf(".");
  if (dotIdx > 0 && dotIdx < clean.length - 1) {
    return {
      schema: clean.slice(0, dotIdx),
      table: clean.slice(dotIdx + 1),
    };
  }
  return { schema: defaultSchema, table: clean };
}

function extractSqlTargets(
  args: Record<string, unknown>,
  targets: ScopedTarget[],
): boolean {
  let hasTargetlessStatement = false;
  for (const sqlKey of SQL_ARG_KEYS) {
    const sqlVal = args[sqlKey];
    if (typeof sqlVal === "string" && sqlVal.trim() !== "") {
      const extracted = extractSqlRelations(sqlVal);
      if (extracted.length === 0) {
        hasTargetlessStatement = true;
      }
      for (const rel of extracted) {
        // [INVARIANT]: Raw SQL ignores args.schema; unqualified relations resolve against "public".
        targets.push({ schema: rel.schema ?? "public", table: rel.table });
      }
    }
  }
  // [INVARIANT]: Scan SQL fragment predicates for subqueries without failing closed on plain predicates.
  for (const fragKey of SQL_FRAGMENT_ARG_KEYS) {
    const fragVal = args[fragKey];
    if (typeof fragVal === "string" && fragVal.trim() !== "") {
      for (const rel of extractSqlRelations(fragVal)) {
        targets.push({ schema: rel.schema ?? "public", table: rel.table });
      }
    }
  }
  if (Array.isArray(args["statements"])) {
    for (const stmt of args["statements"]) {
      const stmtSql = isRecord(stmt) ? (stmt["sql"] ?? stmt["query"]) : undefined;
      if (typeof stmtSql === "string" && stmtSql.trim() !== "") {
        const extracted = extractSqlRelations(stmtSql);
        if (extracted.length === 0) hasTargetlessStatement = true;
        for (const rel of extracted) {
          targets.push({ schema: rel.schema ?? "public", table: rel.table });
        }
      }
    }
  }
  return hasTargetlessStatement;
}

function extractTargetsFromArgs(
  toolName: string,
  args: unknown,
): ScopedTarget[] {
  if (!isRecord(args)) {
    return [];
  }
  // [INVARIANT]: Fail closed when pg_table_sizes uses a wildcard pattern or omits schema because the matched relation set cannot be scoped statically.
  if (
    toolName === "pg_table_sizes" &&
    (args["pattern"] !== undefined || args["schema"] === undefined)
  ) {
    return [];
  }
  const explicitSchema =
    typeof args["schema"] === "string" && args["schema"].trim() !== ""
      ? args["schema"].replace(/"/g, "").trim()
      : typeof args["schemaName"] === "string" &&
          args["schemaName"].trim() !== ""
        ? args["schemaName"].replace(/"/g, "").trim()
        : undefined;
  const defaultSchema = explicitSchema ?? "public";
  const targets: ScopedTarget[] = [];

  if (SCHEMA_TOOLS_USING_NAME.has(toolName)) {
    for (const key of SCHEMA_NAME_ALIASES) {
      const val = args[key];
      if (typeof val === "string" && val.trim() !== "") {
        targets.push({ schema: val.replace(/"/g, "").trim() });
      }
    }
  } else if (!NON_RELATION_NAME_TOOLS.has(toolName)) {
    for (const key of RELATION_NAME_ALIASES) {
      const val = args[key];
      if (typeof val === "string" && val.trim() !== "") {
        targets.push(splitQualifiedRelation(val, defaultSchema));
      }
    }
  }

  for (const key of TABLE_ARG_KEYS) {
    const val = args[key];
    if (typeof val === "string" && val.trim() !== "") {
      targets.push(splitQualifiedRelation(val, defaultSchema));
    }
  }

  // [INVARIANT]: Returning [] triggers a fail-closed InsufficientScopeError in authorizeToolCall rather than skipping granular scope checks.
  if (extractSqlTargets(args, targets)) {
    return [];
  }

  if (targets.length === 0 && explicitSchema !== undefined) {
    targets.push({ schema: explicitSchema });
  }

  return targets;
}

function hasGranularPatterns(
  scopes: readonly string[],
): { hasDb: boolean; hasSchema: boolean; hasTable: boolean } {
  let hasDb = false;
  let hasSchema = false;
  let hasTable = false;
  for (const s of scopes) {
    if (SCOPE_PATTERNS.DATABASE.test(s)) hasDb = true;
    else if (SCOPE_PATTERNS.SCHEMA.test(s)) hasSchema = true;
    else if (SCOPE_PATTERNS.TABLE.test(s)) hasTable = true;
  }
  return { hasDb, hasSchema, hasTable };
}

/**
 * Authorize an authenticated tool call against base (`read`/`write`/`admin`/`full`)
 * and granular (`db:{name}`, `schema:{name}`, `table:{schema}:{table}`) scopes.
 */
export function authorizeToolCall(
  context: AuthenticatedContext,
  toolOrName:
    | string
    | Pick<ToolDefinition, "name" | "annotations" | "requiredScopes">,
  args: unknown,
  connectedDatabase?: string,
): void {
  if (!context.authenticated) {
    throw new TokenMissingError();
  }

  const toolName =
    typeof toolOrName === "string" ? toolOrName : toolOrName.name;
  const requiredBase =
    typeof toolOrName === "string"
      ? getRequiredScope(toolOrName)
      : resolveToolRequiredScope(toolOrName);

  if (!hasScope(context.scopes, requiredBase)) {
    throw new InsufficientScopeError([requiredBase]);
  }

  // Admin or full scope grants unrestricted access across databases/schemas/tables
  if (
    hasScope(context.scopes, SCOPES.ADMIN) ||
    hasScope(context.scopes, SCOPES.FULL)
  ) {
    return;
  }

  const granular = hasGranularPatterns(context.scopes);
  if (
    granular.hasDb &&
    connectedDatabase !== undefined &&
    connectedDatabase !== "" &&
    !hasDatabaseScope(context.scopes, connectedDatabase)
  ) {
    throw new InsufficientScopeError([`db:${connectedDatabase}`]);
  }

  if (!granular.hasSchema && !granular.hasTable) {
    return;
  }

  const targets = extractTargetsFromArgs(toolName, args);
  if (targets.length === 0) {
    throw new InsufficientScopeError([
      granular.hasTable ? "table:{schema}:{table}" : "schema:{name}",
    ]);
  }

  for (const target of targets) {
    if (target.table !== undefined) {
      if (!hasTableScope(context.scopes, target.schema, target.table)) {
        throw new InsufficientScopeError([
          `table:${target.schema}:${target.table}`,
        ]);
      }
    } else if (granular.hasTable && !hasSchemaScope(context.scopes, target.schema)) {
      throw new InsufficientScopeError([`schema:${target.schema}`]);
    } else if (!hasSchemaScope(context.scopes, target.schema)) {
      throw new InsufficientScopeError([`schema:${target.schema}`]);
    }
  }
}

/**
 * Authorize an MCP resource read (`postgres://audit` -> `admin`, all others -> `read`).
 * For non-`admin`/`full` tokens, `db:{name}` requires matching `connectedDatabase`, and
 * `schema:*`/`table:*:*` tokens require `admin` for any URI outside `postgres://help` and `skill://`.
 */
export function authorizeResourceRead(
  context: AuthenticatedContext,
  uri: string,
  connectedDatabase?: string,
): void {
  if (!context.authenticated) {
    throw new TokenMissingError();
  }
  const required = uri.startsWith("postgres://audit")
    ? SCOPES.ADMIN
    : SCOPES.READ;
  if (!hasScope(context.scopes, required)) {
    throw new InsufficientScopeError([required]);
  }
  if (
    hasScope(context.scopes, SCOPES.ADMIN) ||
    hasScope(context.scopes, SCOPES.FULL)
  ) {
    return;
  }
  const granular = hasGranularPatterns(context.scopes);
  if (
    granular.hasDb &&
    connectedDatabase !== undefined &&
    connectedDatabase !== "" &&
    !hasDatabaseScope(context.scopes, connectedDatabase)
  ) {
    throw new InsufficientScopeError([`db:${connectedDatabase}`]);
  }
  if (
    (granular.hasSchema || granular.hasTable) &&
    uri !== "postgres://help" &&
    !uri.startsWith("postgres://help/") &&
    !uri.startsWith("skill://")
  ) {
    throw new InsufficientScopeError([SCOPES.ADMIN]);
  }
}

/**
 * Authorize an MCP prompt read (`read` scope minimum).
 */
export function authorizePromptRead(context: AuthenticatedContext): void {
  if (!context.authenticated) {
    throw new TokenMissingError();
  }
  if (!hasScope(context.scopes, SCOPES.READ)) {
    throw new InsufficientScopeError([SCOPES.READ]);
  }
}
