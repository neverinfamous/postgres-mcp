/**
 * postgres-mcp - Execution-Time Granular Scope Enforcement
 *
 * [BOUNDARY]: Enforces both standard (`read` < `write` < `admin` < `full`) and
 * resource-granular (`db:{name}`, `schema:{name}`, `table:{schema}:{table}`) OAuth 2.1
 * scopes across direct MCP tool invocations, Code Mode `pg.*` calls, resources, and prompts.
 * Target extraction lives in `./scope-target-extraction.ts`.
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
import { isRecord } from "../utils/type-guards.js";
import { extractTargetsFromArgs } from "./scope-target-extraction.js";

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

const UNFILTERED_CLUSTER_DB_TOOLS = new Set([
  "pg_kcache_top_cpu",
  "pg_kcache_top_io",
  "pg_kcache_resource_analysis",
  "pg_stat_activity",
  "pg_locks",
  "pg_stat_statements",
  "pg_query_plan_stats",
  "pg_detect_query_anomalies",
  "pg_detect_connection_spike",
  "pg_replication_slots",
  "pg_logical_replication",
  "pg_wal_receiver",
  "pg_wal_status",
  "pg_replication_status",
  "pg_recovery_status",
  "pg_replication_lag",
  "pg_role_list",
  "pg_role_grants",
  "pg_role_attributes",
  "pg_role_rls_policies",
  "pg_user_roles",
  "pg_security_firewall_status",
  "pg_security_ssl_status",
  "pg_show_settings",
  "pg_system_health",
  "pg_connection_pool_optimize",
  "pg_analyze_workload_indexes",
  "pg_bouncer_pools",
  "pg_bouncer_stats",
  "pg_bouncer_databases",
  "pg_bouncer_lists",
  "pg_bouncer_config",
  "pg_patroni_status",
  "pg_patroni_cluster",
  "pg_patroni_health",
  "pg_patroni_config",
  "pg_patroni_history",
  "pg_backrest_version",
  "pg_backrest_info",
  "pg_backrest_check",
  "pg_backrest_verify",
  "pg_backrest_archive_status",
]);

const DB_FILTERABLE_CLUSTER_TOOLS = new Map<string, "database" | "dbname">([
  ["pg_connection_stats", "database"],
  ["pg_kcache_query_stats", "dbname"],
  ["pg_kcache_database_stats", "database"],
  ["pg_bouncer_clients", "database"],
  ["pg_bouncer_servers", "database"],
]);

const CLUSTER_WIDE_DB_RESOURCES = new Set([
  "postgres://activity",
  "postgres://locks",
  "postgres://kcache",
  "postgres://cron",
  "postgres://replication",
  "postgres://performance",
  "postgres://settings",
]);

function readOptionalDbArg(
  args: unknown,
  key: "database" | "dbname",
): string | undefined {
  if (!isRecord(args)) return undefined;
  const val = args[key];
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed !== "" ? trimmed : undefined;
}

function authorizeDatabaseGranularScope(
  scopes: string[],
  toolName: string,
  args: unknown,
  connectedDatabase?: string,
): void {
  if (
    connectedDatabase !== undefined &&
    connectedDatabase !== "" &&
    !hasDatabaseScope(scopes, connectedDatabase)
  ) {
    throw new InsufficientScopeError([`db:${connectedDatabase}`]);
  }
  // [INVARIANT]: Under db:{name} tokens, fail closed on unfiltered cluster tools, conflicting database/dbname aliases, or omitted DB filters.
  if (UNFILTERED_CLUSTER_DB_TOOLS.has(toolName)) {
    throw new InsufficientScopeError(["db:{name}"]);
  }
  const databaseArg = readOptionalDbArg(args, "database");
  const dbnameArg = readOptionalDbArg(args, "dbname");
  if (
    databaseArg !== undefined &&
    dbnameArg !== undefined &&
    databaseArg !== dbnameArg
  ) {
    throw new InsufficientScopeError(["db:{name}"]);
  }
  const requestedDb = databaseArg ?? dbnameArg;
  if (requestedDb !== undefined && !hasDatabaseScope(scopes, requestedDb)) {
    throw new InsufficientScopeError([`db:${requestedDb}`]);
  }
  const requiredDbParam = DB_FILTERABLE_CLUSTER_TOOLS.get(toolName);
  if (requiredDbParam !== undefined) {
    const canonicalDbArg =
      requiredDbParam === "dbname" ? dbnameArg : databaseArg;
    if (canonicalDbArg === undefined) {
      throw new InsufficientScopeError(["db:{name}"]);
    }
  }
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

  if (
    hasScope(context.scopes, SCOPES.ADMIN) ||
    hasScope(context.scopes, SCOPES.FULL)
  ) {
    return;
  }

  const granular = hasGranularPatterns(context.scopes);
  if (granular.hasDb) {
    authorizeDatabaseGranularScope(
      context.scopes,
      toolName,
      args,
      connectedDatabase,
    );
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
    } else if (!hasSchemaScope(context.scopes, target.schema)) {
      throw new InsufficientScopeError([`schema:${target.schema}`]);
    }
  }
}

function normalizeResourceUriForScope(uri: string): string | null {
  try {
    const parsed = new URL(uri);
    const protocol = parsed.protocol.toLowerCase();
    const hostname = parsed.hostname.toLowerCase();
    let pathname = parsed.pathname;
    while (pathname.endsWith("/")) {
      pathname = pathname.slice(0, -1);
    }
    return `${protocol}//${hostname}${pathname}`;
  } catch {
    return null;
  }
}

/**
 * Authorize an MCP resource read (`postgres://audit` -> `admin`, all others -> `read`).
 * For non-`admin`/`full` tokens, `db:{name}` tokens must match `connectedDatabase`
 * and fail closed on cluster-wide diagnostic resources, while `schema:*`/`table:*:*`
 * tokens fail closed with `InsufficientScopeError([admin])` for any URI outside
 * `postgres://help` and `skill://`.
 */
export function authorizeResourceRead(
  context: AuthenticatedContext,
  uri: string,
  connectedDatabase?: string,
): void {
  if (!context.authenticated) {
    throw new TokenMissingError();
  }
  const normalizedUri = normalizeResourceUriForScope(uri);
  const isAuditUri =
    normalizedUri === null ||
    normalizedUri === "postgres://audit" ||
    normalizedUri.startsWith("postgres://audit/");
  const required = isAuditUri ? SCOPES.ADMIN : SCOPES.READ;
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
  if (granular.hasDb) {
    if (
      connectedDatabase !== undefined &&
      connectedDatabase !== "" &&
      !hasDatabaseScope(context.scopes, connectedDatabase)
    ) {
      throw new InsufficientScopeError([`db:${connectedDatabase}`]);
    }
    if (normalizedUri !== null && CLUSTER_WIDE_DB_RESOURCES.has(normalizedUri)) {
      throw new InsufficientScopeError([SCOPES.ADMIN]);
    }
  }
  if (
    (granular.hasSchema || granular.hasTable) &&
    normalizedUri !== "postgres://help" &&
    (normalizedUri === null ||
      (!normalizedUri.startsWith("postgres://help/") &&
        !normalizedUri.startsWith("skill://")))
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
