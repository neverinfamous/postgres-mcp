/**
 * PostgreSQL Role Management - Privilege Tools
 *
 * Tools for granting/revoking privileges and role membership.
 * 4 tools total.
 */

import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { QueryError, ValidationError } from "../../../../types/errors.js";
import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
  ErrorResponse,
} from "../../../../types/index.js";
import { readOnly, adminIdempotent } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { asBoolean, asString } from "../../../../utils/type-guards.js";
import { createResponseFenceNonce } from "../../../../utils/log-sanitizer.js";
import { fenceMetadataIdentifier } from "../../metadata-fencing.js";
import {
  RoleGrantsSchemaBase,
  RoleGrantsSchema,
  RoleGrantSchemaBase,
  RoleGrantSchema,
  RoleAssignSchemaBase,
  RoleAssignSchema,
  // Output schemas
  RoleGrantsOutputSchema,
  RoleGrantOutputSchema,
  RoleAssignOutputSchema,
} from "../../schemas/index.js";
import {
  validateIdentifier,
  roleExists,
  VALID_PRIVILEGES,
  validatePrivileges,
  resolvePrivilegeTarget,
  createRoleRevokeTool,
} from "./privilege-revoke.js";

export { createRoleRevokeTool };

// =============================================================================
// pg_role_grants
// =============================================================================

function fenceTableGrantRow(
  row: Record<string, unknown>,
  nonce: string,
): Record<string, unknown> {
  return {
    ...row,
    ...(typeof row["table_schema"] === "string"
      ? { table_schema: fenceMetadataIdentifier(row["table_schema"], nonce) }
      : {}),
    ...(typeof row["table_name"] === "string"
      ? { table_name: fenceMetadataIdentifier(row["table_name"], nonce) }
      : {}),
  };
}

async function handleRoleGrants(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown> | ErrorResponse> {
  try {
    const parsed = RoleGrantsSchema.parse(params);
    const includeTableGrants = parsed.includeTableGrants ?? true;

    const exists = await roleExists(adapter, parsed.role);
    if (!exists) {
      return {
        ...formatHandlerErrorResponse(
          new QueryError(`Role '${parsed.role}' does not exist`),
          { tool: "pg_role_grants" },
        ),
        exists: false,
        role: parsed.role,
      };
    }

    const [memberResult, grantsResult] = await Promise.all([
      adapter.executeQuery(
        `SELECT r.rolname AS role, m.admin_option AS "adminOption"
        FROM pg_auth_members m
        JOIN pg_roles r ON r.oid = m.roleid
        JOIN pg_roles u ON u.oid = m.member
        WHERE u.rolname = $1
        ORDER BY r.rolname`,
        [parsed.role],
      ),
      includeTableGrants
        ? adapter.executeQuery(
            `SELECT table_schema, table_name, privilege_type, is_grantable
            FROM information_schema.role_table_grants
            WHERE grantee = $1
            ORDER BY table_schema, table_name, privilege_type`,
            [parsed.role],
          )
        : Promise.resolve(null),
    ]);

    const nonce = createResponseFenceNonce();
    const memberOf = (memberResult.rows ?? []).map(
      (row: Record<string, unknown>) => ({
        role: fenceMetadataIdentifier(asString(row["role"]), nonce),
        adminOption: asBoolean(row["adminOption"]),
      }),
    );

    const tableGrants =
      grantsResult !== null
        ? (grantsResult.rows ?? []).map((row: Record<string, unknown>) =>
            fenceTableGrantRow(row, nonce),
          )
        : undefined;

    return {
      success: true,
      exists: true,
      role: fenceMetadataIdentifier(parsed.role, nonce),
      memberOf,
      tableGrants,
    };
  } catch (err) {
    return formatHandlerErrorResponse(err, { tool: "pg_role_grants" });
  }
}

/**
 * Show privileges granted to a role
 */
export function createRoleGrantsTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_role_grants",
    description:
      "Show privileges and memberships for a PostgreSQL role. Includes membership in other roles and optionally table-level grants.",
    group: "roles",
    inputSchema: RoleGrantsSchemaBase.partial(),
    outputSchema: RoleGrantsOutputSchema,
    annotations: readOnly("Role Grants"),
    icons: getToolIcons("roles", readOnly("Role Grants")),
    handler: (params: unknown, _context: RequestContext) =>
      handleRoleGrants(adapter, params),
  };
}

// =============================================================================
// pg_role_grant
// =============================================================================

async function handleRoleGrant(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown> | ErrorResponse> {
  try {
    const parsed = RoleGrantSchema.parse(params);
    const schema = parsed.schema ?? "public";
    const withGrantOption = parsed.withGrantOption ?? false;

    if (!validateIdentifier(parsed.role)) {
      return formatHandlerErrorResponse(
        new ValidationError(`Invalid role name: '${parsed.role}'`),
        { tool: "pg_role_grant" },
      );
    }

    const exists = await roleExists(adapter, parsed.role);
    if (!exists) {
      return {
        ...formatHandlerErrorResponse(
          new QueryError(`Role '${parsed.role}' does not exist`),
          { tool: "pg_role_grant" },
        ),
        exists: false,
        role: parsed.role,
      };
    }

    if (parsed.privileges.length === 0) {
      return formatHandlerErrorResponse(
        new ValidationError("At least one privilege must be specified"),
        { tool: "pg_role_grant" },
      );
    }

    const privCheck = validatePrivileges(parsed.privileges);
    if (!privCheck.valid) {
      return formatHandlerErrorResponse(
        new ValidationError(
          `Invalid privilege(s): ${privCheck.invalid.join(", ")}. Valid: ${[...VALID_PRIVILEGES].join(", ")}`,
        ),
        { tool: "pg_role_grant" },
      );
    }

    const resolved = await resolvePrivilegeTarget(adapter, {
      schema,
      table: parsed.table,
      objectType: parsed.objectType,
      allowStarTable: true,
      missingTargetMessage:
        "Either 'table' or 'objectType' of SCHEMA/ALL TABLES IN SCHEMA is required",
      tool: "pg_role_grant",
    });
    if (!resolved.ok) {
      return resolved.error;
    }

    const privList = parsed.privileges.map((p) => p.toUpperCase()).join(", ");
    let sql = `GRANT ${privList} ON ${resolved.target} TO "${parsed.role}"`;
    if (withGrantOption) {
      sql += " WITH GRANT OPTION";
    }

    await adapter.executeQuery(sql);

    return {
      success: true,
      role: parsed.role,
      privileges: parsed.privileges,
      target: resolved.target,
    };
  } catch (err) {
    return formatHandlerErrorResponse(err, { tool: "pg_role_grant" });
  }
}

/**
 * Grant privileges on objects to a role
 */
export function createRoleGrantTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_role_grant",
    description:
      "Grant privileges (SELECT, INSERT, UPDATE, DELETE, ALL, etc.) on tables, schemas, sequences, or functions to a PostgreSQL role.",
    group: "roles",
    inputSchema: RoleGrantSchemaBase.partial(),
    outputSchema: RoleGrantOutputSchema,
    annotations: adminIdempotent("Grant Privileges"),
    icons: getToolIcons("roles", adminIdempotent("Grant Privileges")),
    handler: (params: unknown, _context: RequestContext) =>
      handleRoleGrant(adapter, params),
  };
}

// =============================================================================
// pg_role_assign
// =============================================================================

/**
 * Grant role membership to a user/role
 */
export function createRoleAssignTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_role_assign",
    description:
      "Assign (grant) a role to a user/role, establishing role membership. Optionally with ADMIN OPTION to allow re-granting.",
    group: "roles",
    inputSchema: RoleAssignSchemaBase.partial(),
    outputSchema: RoleAssignOutputSchema,
    annotations: adminIdempotent("Assign Role"),
    icons: getToolIcons("roles", adminIdempotent("Assign Role")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = RoleAssignSchema.parse(params);
        const withAdminOption = parsed.withAdminOption ?? false;

        if (!validateIdentifier(parsed.role)) {
          return formatHandlerErrorResponse(
            new ValidationError(`Invalid role name: '${parsed.role}'`),
            { tool: "pg_role_assign" },
          );
        }
        if (!validateIdentifier(parsed.user)) {
          return formatHandlerErrorResponse(
            new ValidationError(`Invalid user name: '${parsed.user}'`),
            { tool: "pg_role_assign" },
          );
        }

        const [roleExistsVal, userExistsVal] = await Promise.all([
          roleExists(adapter, parsed.role),
          roleExists(adapter, parsed.user),
        ]);
        if (!roleExistsVal) {
          return {
            ...formatHandlerErrorResponse(
              new QueryError(`Role '${parsed.role}' does not exist`),
              { tool: "pg_role_assign" },
            ),
            exists: false,
            role: parsed.role,
          };
        }

        if (!userExistsVal) {
          return {
            ...formatHandlerErrorResponse(
              new QueryError(`User/role '${parsed.user}' does not exist`),
              { tool: "pg_role_assign" },
            ),
            exists: false,
            user: parsed.user,
          };
        }

        const withSet = parsed.withSet;
        let sql = `GRANT "${parsed.role}" TO "${parsed.user}"`;
        if (withSet === false) {
          const opts = withAdminOption
            ? ["ADMIN TRUE", "SET FALSE"]
            : ["SET FALSE"];
          sql += ` WITH ${opts.join(", ")}`;
        } else if (withAdminOption) {
          sql += " WITH ADMIN OPTION";
        }

        await adapter.executeQuery(sql);

        return {
          success: true,
          role: parsed.role,
          user: parsed.user,
          withAdminOption,
          withSet: withSet ?? true,
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_role_assign" });
      }
    },
  };
}
