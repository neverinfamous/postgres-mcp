/**
 * PostgreSQL Security - User Privileges Tool
 *
 * Comprehensive privilege reporting for PostgreSQL roles.
 */

import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnlySensitive } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { asString } from "../../../../utils/type-guards.js";
import { logger } from "../../../../utils/logger.js";
import { runSequential } from "../../../../utils/async-helpers.js";
import {
  UserPrivilegesSchemaBase,
  UserPrivilegesSchema,
  UserPrivilegesOutputSchema,
} from "../../schemas/index.js";

async function fetchRoleMemberships(
  adapter: PostgresAdapter,
  roleName: string,
): Promise<string[]> {
  try {
    const memberResult = await adapter.executeQuery(
      `
      SELECT b.rolname as granted_role
      FROM pg_auth_members m
      JOIN pg_roles a ON m.member = a.oid
      JOIN pg_roles b ON m.roleid = b.oid
      WHERE a.rolname = $1
      ORDER BY b.rolname
    `,
      [roleName],
    );
    return (memberResult.rows ?? []).map((row: Record<string, unknown>) =>
      asString(row["granted_role"]),
    );
  } catch (error: unknown) {
    logger.warn("Failed to fetch role memberships", {
      roleName,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

async function fetchRoleGrantCount(
  adapter: PostgresAdapter,
  roleName: string,
): Promise<number> {
  try {
    const grantsResult = await adapter.executeQuery(
      `
      SELECT count(*) as cnt
      FROM information_schema.role_table_grants
      WHERE grantee = $1
    `,
      [roleName],
    );
    return Number(grantsResult.rows?.[0]?.["cnt"] ?? 0);
  } catch (error: unknown) {
    logger.warn("Failed to fetch role grant count", {
      roleName,
      error: error instanceof Error ? error.message : String(error),
    });
    return 0;
  }
}

async function fetchRoleTableGrants(
  adapter: PostgresAdapter,
  roleName: string,
): Promise<Record<string, unknown>[]> {
  try {
    const grantsResult = await adapter.executeQuery(
      `
      SELECT
        table_schema as schema,
        table_name,
        privilege_type,
        is_grantable
      FROM information_schema.role_table_grants
      WHERE grantee = $1
      ORDER BY table_schema, table_name, privilege_type
      LIMIT 100
    `,
      [roleName],
    );
    return grantsResult.rows ?? [];
  } catch (error: unknown) {
    logger.warn("Failed to fetch role table grants", {
      roleName,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

async function buildRolePrivilegeEntry(
  adapter: PostgresAdapter,
  roleRow: Record<string, unknown>,
  options: { includeRoles: boolean; summary: boolean; includeGrants: boolean },
): Promise<Record<string, unknown>> {
  const roleName = asString(roleRow["role_name"]);
  const memberOf = options.includeRoles
    ? await fetchRoleMemberships(adapter, roleName)
    : [];

  if (options.summary) {
    const grantCount = await fetchRoleGrantCount(adapter, roleName);
    return {
      role: roleName,
      isSuperuser: roleRow["is_superuser"],
      canLogin: roleRow["can_login"],
      canCreateDb: roleRow["can_create_db"],
      canCreateRole: roleRow["can_create_role"],
      isReplication: roleRow["is_replication"],
      bypassRls: roleRow["bypass_rls"],
      grantCount,
      roleCount: memberOf.length,
    };
  }

  const tableGrants = options.includeGrants
    ? await fetchRoleTableGrants(adapter, roleName)
    : [];

  return {
    role: roleName,
    attributes: {
      isSuperuser: roleRow["is_superuser"],
      canLogin: roleRow["can_login"],
      canCreateDb: roleRow["can_create_db"],
      canCreateRole: roleRow["can_create_role"],
      isReplication: roleRow["is_replication"],
      bypassRls: roleRow["bypass_rls"],
      inherits: roleRow["inherits"],
      connectionLimit: roleRow["connection_limit"],
      validUntil: roleRow["valid_until"],
    },
    memberOf,
    ...(options.includeGrants ? { tableGrants } : {}),
  };
}

async function fetchRolesRows(
  adapter: PostgresAdapter,
  user: string | undefined,
  resultLimit: number,
): Promise<Record<string, unknown>[]> {
  let rolesQuery = `
    SELECT
      r.rolname as role_name,
      r.rolsuper as is_superuser,
      r.rolinherit as inherits,
      r.rolcreaterole as can_create_role,
      r.rolcreatedb as can_create_db,
      r.rolcanlogin as can_login,
      r.rolreplication as is_replication,
      r.rolbypassrls as bypass_rls,
      r.rolconnlimit as connection_limit,
      r.rolvaliduntil as valid_until
    FROM pg_roles r
  `;
  const queryParams: string[] = [];
  if (user) {
    rolesQuery += ` WHERE r.rolname = $1`;
    queryParams.push(user);
  } else {
    rolesQuery += ` WHERE r.rolname NOT LIKE 'pg_%'`;
  }
  rolesQuery += ` ORDER BY r.rolname LIMIT $${String(queryParams.length + 1)}`;
  queryParams.push(String(resultLimit));
  const rolesResult = await adapter.executeQuery(rolesQuery, queryParams);
  return rolesResult.rows ?? [];
}

async function handleUserPrivileges(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { user, includeRoles, summary, includeGrants, limit } =
      UserPrivilegesSchema.parse(params);
    const resultLimit = limit ?? 50;

    if (user) {
      const roleCheck = await adapter.executeQuery(
        `SELECT 1 FROM pg_roles WHERE rolname = $1`,
        [user],
      );
      if (!roleCheck.rows || roleCheck.rows.length === 0) {
        return {
          success: false,
          error: `Role '${user}' does not exist.`,
          code: "OBJECT_NOT_FOUND",
          category: "resource",
          recoverable: false,
        };
      }
    }

    const roleRows = await fetchRolesRows(adapter, user, resultLimit);
    const userPrivileges = await runSequential(roleRows, (roleRow) =>
      buildRolePrivilegeEntry(adapter, roleRow, {
        includeRoles,
        summary,
        includeGrants,
      }),
    );

    let limited = false;
    if (!user) {
      const totalCountResult = await adapter.executeQuery(
        `SELECT count(*) as cnt FROM pg_roles WHERE rolname NOT LIKE 'pg_%'`,
      );
      limited = Number(totalCountResult.rows?.[0]?.["cnt"] ?? 0) > resultLimit;
    }

    return {
      success: true,
      users: userPrivileges,
      count: userPrivileges.length,
      summary,
      ...(limited ? { limited: true } : {}),
    };
  } catch (err) {
    return formatHandlerErrorResponse(err, {
      tool: "pg_security_user_privileges",
    });
  }
}

/**
 * Get comprehensive user/role privileges
 */
export function createSecurityUserPrivilegesTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_security_user_privileges",
    description:
      "Get comprehensive privilege report for PostgreSQL roles including attributes, membership, and object grants.",
    group: "security",
    inputSchema: UserPrivilegesSchemaBase,
    outputSchema: UserPrivilegesOutputSchema,
    annotations: readOnlySensitive("User Privileges"),
    icons: getToolIcons("security", readOnlySensitive("User Privileges")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleUserPrivileges(adapter, params),
  };
}
