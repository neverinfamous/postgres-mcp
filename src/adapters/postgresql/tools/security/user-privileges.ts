/**
 * PostgreSQL Security - User Privileges Tool
 *
 * Comprehensive privilege reporting for PostgreSQL roles.
 */

import {
  formatHandlerErrorResponse,
  getPgSqlState,
} from "../core/error-helpers.js";
import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnlySensitive } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  asNullableIsoString,
  asNumber,
  asString,
} from "../../../../utils/type-guards.js";
import {
  createResponseFenceNonce,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";
import { fenceMetadataIdentifier } from "../../metadata-fencing.js";
import { logger } from "../../../../utils/logger.js";
import {
  UserPrivilegesSchemaBase,
  UserPrivilegesSchema,
  UserPrivilegesOutputSchema,
} from "../../schemas/index.js";

async function fetchRoleMembershipsBatch(
  adapter: PostgresAdapter,
  roleNames: readonly string[],
  warnings: string[],
): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  if (roleNames.length === 0) return map;
  try {
    const memberResult = await adapter.executeQuery(
      `
      SELECT a.rolname as member_name, b.rolname as granted_role
      FROM pg_auth_members m
      JOIN pg_roles a ON m.member = a.oid
      JOIN pg_roles b ON m.roleid = b.oid
      WHERE a.rolname = ANY($1)
      ORDER BY a.rolname, b.rolname
    `,
      [roleNames],
    );
    for (const row of memberResult.rows ?? []) {
      const member = asString(row["member_name"]);
      const granted = asString(row["granted_role"]);
      let list = map.get(member);
      if (list === undefined) {
        list = [];
        map.set(member, list);
      }
      list.push(granted);
    }
  } catch (error: unknown) {
    if (getPgSqlState(error) !== "42501") throw error;
    warnings.push("Insufficient privilege (42501) to fetch role memberships.");
    logger.warn("Failed to fetch role memberships", {
      error: sanitizeLogText(error instanceof Error ? error.message : String(error)),
    });
  }
  return map;
}

async function fetchRoleGrantCountsBatch(
  adapter: PostgresAdapter,
  roleNames: readonly string[],
  warnings: string[],
): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  if (roleNames.length === 0) return map;
  try {
    const grantsResult = await adapter.executeQuery(
      `
      SELECT grantee, count(*) as cnt
      FROM information_schema.role_table_grants
      WHERE grantee = ANY($1)
      GROUP BY grantee
    `,
      [roleNames],
    );
    for (const row of grantsResult.rows ?? []) {
      map.set(asString(row["grantee"]), asNumber(row["cnt"], 0));
    }
  } catch (error: unknown) {
    if (getPgSqlState(error) !== "42501") throw error;
    warnings.push("Insufficient privilege (42501) to fetch role grant counts.");
    logger.warn("Failed to fetch role grant counts", {
      error: sanitizeLogText(error instanceof Error ? error.message : String(error)),
    });
  }
  return map;
}

async function fetchRoleTableGrantsBatch(
  adapter: PostgresAdapter,
  roleNames: readonly string[],
  warnings: string[],
): Promise<{
  grants: Map<string, Record<string, unknown>[]>;
  truncatedRoles: Set<string>;
}> {
  const map = new Map<string, Record<string, unknown>[]>();
  const truncatedRoles = new Set<string>();
  if (roleNames.length === 0) return { grants: map, truncatedRoles };
  try {
    // [BOUNDARY]: Fetch rn <= 101 so roles exceeding 100 grants emit tableGrantsTruncated: true.
    const grantsResult = await adapter.executeQuery(
      `
      WITH ranked AS (
        SELECT
          grantee,
          table_schema as schema,
          table_name,
          privilege_type,
          is_grantable,
          ROW_NUMBER() OVER (PARTITION BY grantee ORDER BY table_schema, table_name, privilege_type) as rn
        FROM information_schema.role_table_grants
        WHERE grantee = ANY($1)
      )
      SELECT grantee, schema, table_name, privilege_type, is_grantable
      FROM ranked
      WHERE rn <= 101
      ORDER BY grantee, schema, table_name, privilege_type
    `,
      [roleNames],
    );
    for (const row of grantsResult.rows ?? []) {
      const grantee = asString(row["grantee"]);
      let list = map.get(grantee);
      if (list === undefined) {
        list = [];
        map.set(grantee, list);
      }
      if (list.length >= 100) {
        truncatedRoles.add(grantee);
        continue;
      }
      list.push({
        schema: row["schema"],
        table_name: row["table_name"],
        privilege_type: row["privilege_type"],
        is_grantable: row["is_grantable"],
      });
    }
  } catch (error: unknown) {
    if (getPgSqlState(error) !== "42501") throw error;
    warnings.push("Insufficient privilege (42501) to fetch role table grants.");
    logger.warn("Failed to fetch role table grants", {
      error: sanitizeLogText(error instanceof Error ? error.message : String(error)),
    });
  }
  return { grants: map, truncatedRoles };
}

function buildRolePrivilegeEntryFromBatch(
  roleRow: Record<string, unknown>,
  options: { includeRoles: boolean; summary: boolean; includeGrants: boolean },
  membershipsMap: ReadonlyMap<string, string[]>,
  grantCountsMap: ReadonlyMap<string, number>,
  tableGrantsMap: ReadonlyMap<string, Record<string, unknown>[]>,
  truncatedRoles: ReadonlySet<string>,
  nonce: string,
): Record<string, unknown> {
  const roleName = asString(roleRow["role_name"]);
  const fencedRole = fenceMetadataIdentifier(roleName, nonce);
  const memberOf = options.includeRoles
    ? (membershipsMap.get(roleName) ?? []).map((m) =>
        fenceMetadataIdentifier(m, nonce),
      )
    : [];

  if (options.summary) {
    return {
      role: fencedRole,
      isSuperuser: roleRow["is_superuser"],
      canLogin: roleRow["can_login"],
      canCreateDb: roleRow["can_create_db"],
      canCreateRole: roleRow["can_create_role"],
      isReplication: roleRow["is_replication"],
      bypassRls: roleRow["bypass_rls"],
      grantCount: grantCountsMap.get(roleName) ?? 0,
      roleCount: memberOf.length,
    };
  }

  return {
    role: fencedRole,
    attributes: {
      isSuperuser: roleRow["is_superuser"],
      canLogin: roleRow["can_login"],
      canCreateDb: roleRow["can_create_db"],
      canCreateRole: roleRow["can_create_role"],
      isReplication: roleRow["is_replication"],
      bypassRls: roleRow["bypass_rls"],
      inherits: roleRow["inherits"],
      connectionLimit: roleRow["connection_limit"],
      validUntil: asNullableIsoString(roleRow["valid_until"]),
    },
    memberOf,
    ...(options.includeGrants
      ? {
          tableGrants: (tableGrantsMap.get(roleName) ?? []).map((g) => ({
            ...g,
            ...(typeof g["schema"] === "string"
              ? { schema: fenceMetadataIdentifier(g["schema"], nonce) }
              : {}),
            ...(typeof g["table_name"] === "string"
              ? { table_name: fenceMetadataIdentifier(g["table_name"], nonce) }
              : {}),
          })),
          ...(truncatedRoles.has(roleName)
            ? { tableGrantsTruncated: true }
            : {}),
        }
      : {}),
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

    if (user !== undefined) {
      if (user.trim() === "") {
        return {
          success: false,
          error: "Validation error: user cannot be blank",
          code: "VALIDATION_ERROR",
          category: "validation",
          recoverable: false,
        };
      }
      const roleCheck = await adapter.executeQuery(
        `SELECT 1 FROM pg_roles WHERE rolname = $1`,
        [user],
      );
      if (!roleCheck.rows || roleCheck.rows.length === 0) {
        return {
          success: false,
          error: `Role '${sanitizeLogText(user)}' does not exist.`,
          code: "OBJECT_NOT_FOUND",
          category: "resource",
          recoverable: false,
        };
      }
    }

    const warnings: string[] = [];
    const roleRows = await fetchRolesRows(adapter, user, resultLimit);
    const roleNames = roleRows.map((r) => asString(r["role_name"]));
    const [membershipsMap, grantCountsMap, tableGrantsResult, totalCountResult] =
      await Promise.all([
        includeRoles
          ? fetchRoleMembershipsBatch(adapter, roleNames, warnings)
          : new Map<string, string[]>(),
        summary
          ? fetchRoleGrantCountsBatch(adapter, roleNames, warnings)
          : new Map<string, number>(),
        !summary && includeGrants
          ? fetchRoleTableGrantsBatch(adapter, roleNames, warnings)
          : { grants: new Map<string, Record<string, unknown>[]>(), truncatedRoles: new Set<string>() },
        !user
          ? adapter.executeQuery(`SELECT count(*) as cnt FROM pg_roles WHERE rolname NOT LIKE 'pg_%'`)
          : null,
      ]);

    const nonce = createResponseFenceNonce();
    const userPrivileges = roleRows.map((roleRow) =>
      buildRolePrivilegeEntryFromBatch(
        roleRow,
        { includeRoles, summary, includeGrants },
        membershipsMap,
        grantCountsMap,
        tableGrantsResult.grants,
        tableGrantsResult.truncatedRoles,
        nonce,
      ),
    );

    const limited =
      !user &&
      totalCountResult !== null &&
      asNumber(totalCountResult.rows?.[0]?.["cnt"], 0) > resultLimit;

    return {
      success: true,
      users: userPrivileges,
      count: userPrivileges.length,
      summary,
      ...(limited ? { limited: true } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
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
    requiredScopes: ["admin"],
    handler: async (params: unknown, _context: RequestContext) =>
      handleUserPrivileges(adapter, params),
  };
}
