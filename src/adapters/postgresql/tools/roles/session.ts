/**
 * PostgreSQL Role Management - Session & RLS Tools
 *
 * Tools for user role inspection, session role switching,
 * and row-level security management.
 * 4 tools total.
 */

import { formatHandlerErrorResponse, getPgSqlState } from "../core/error-helpers.js";
import { QueryError, ValidationError } from "../../../../types/errors.js";
import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly, adminIdempotent } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  asBoolean,
  asString,
  isRecord,
} from "../../../../utils/type-guards.js";
import { createResponseFenceNonce } from "../../../../utils/log-sanitizer.js";
import { fenceMetadataIdentifier } from "../../metadata-fencing.js";
import {
  UserRolesSchemaBase,
  UserRolesSchema,
  RoleSetSchemaBase,
  RoleSetSchema,
  UserRolesOutputSchema,
  RoleSetOutputSchema,
} from "../../schemas/index.js";

export {
  createRoleRlsEnableTool,
  createRoleRlsPoliciesTool,
} from "./rls.js";

// =============================================================================
// Helpers
// =============================================================================

/** Validate a SQL identifier to prevent injection */
function validateIdentifier(name: string): boolean {
  return (
    /^[a-zA-Z_][a-zA-Z0-9_$]*$/.test(name) &&
    Buffer.byteLength(name, "utf8") <= 63
  );
}

// [INVARIANT]: Wrap SET LOCAL ROLE in BEGIN...ROLLBACK (and destroy on rollback failure) so pooled connections never leak role state.
async function runRoleSetOnPoolClient(
  pool: NonNullable<ReturnType<PostgresAdapter["getPool"]>>,
  roleSql: string,
): Promise<{ previousRole: string; currentRole: string }> {
  const client = await pool.getConnection();
  let destroy = false;
  try {
    await client.query("BEGIN");
    const beforeRes = await client.query("SELECT current_user AS current_role");
    const beforeRow: unknown = beforeRes.rows[0];
    const previousRole = isRecord(beforeRow)
      ? asString(beforeRow["current_role"])
      : "";
    await client.query(roleSql);
    const afterRes = await client.query("SELECT current_user AS current_role");
    const afterRow: unknown = afterRes.rows[0];
    const currentRole = isRecord(afterRow)
      ? asString(afterRow["current_role"])
      : "";
    return { previousRole, currentRole };
  } finally {
    try {
      await client.query("ROLLBACK");
    } catch {
      destroy = true;
    }
    pool.releaseConnection(client, destroy);
  }
}

async function runIsolatedRoleSet(
  adapter: PostgresAdapter,
  targetRole: string | null,
  transactionId?: string,
): Promise<{ previousRole: string; currentRole: string }> {
  const roleSql =
    targetRole === null ? "RESET ROLE" : `SET LOCAL ROLE "${targetRole}"`;

  if (transactionId !== undefined) {
    const client = adapter.getTransactionConnection(transactionId);
    if (!client) {
      throw new ValidationError(
        `Invalid or expired transactionId: ${transactionId}. Use pg_transaction_begin first.`,
      );
    }
    const beforeRes = await adapter.executeOnConnection(
      client,
      "SELECT current_user AS current_role",
    );
    const previousRole = asString(beforeRes.rows?.[0]?.["current_role"]);
    await adapter.executeOnConnection(client, roleSql);
    const afterRes = await adapter.executeOnConnection(
      client,
      "SELECT current_user AS current_role",
    );
    return {
      previousRole,
      currentRole: asString(afterRes.rows?.[0]?.["current_role"]),
    };
  }

  const pool =
    typeof adapter.getPool === "function" ? adapter.getPool() : null;
  if (pool !== null) {
    return runRoleSetOnPoolClient(pool, roleSql);
  }

  // Fallback for mocked adapter unit tests without a live ConnectionPool
  const currentResult = await adapter.executeQuery(
    "SELECT current_user AS current_role",
  );
  const previousRole = asString(currentResult.rows?.[0]?.["current_role"]);
  await adapter.executeQuery(
    targetRole === null ? "RESET ROLE" : `SET ROLE "${targetRole}"`,
  );
  const afterResult = await adapter.executeQuery(
    "SELECT current_user AS current_role",
  );
  return {
    previousRole,
    currentRole: asString(afterResult.rows?.[0]?.["current_role"]),
  };
}

/** Check if a role exists via pg_roles */
async function roleExists(
  adapter: PostgresAdapter,
  roleName: string,
): Promise<boolean> {
  const result = await adapter.executeQuery(
    `SELECT 1 FROM pg_roles WHERE rolname = $1`,
    [roleName],
  );
  return (result.rows?.length ?? 0) > 0;
}

// =============================================================================
// pg_user_roles
// =============================================================================

async function handleUserRoles(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = UserRolesSchema.parse(params);

    const exists = await roleExists(adapter, parsed.user);
    if (!exists) {
      return {
        ...formatHandlerErrorResponse(
          new QueryError(`User/role '${parsed.user}' does not exist`),
          { tool: "pg_user_roles" },
        ),
        exists: false,
        user: parsed.user,
      };
    }

    const nonce = createResponseFenceNonce();
    // set_option is PG 16+, so we use a try/catch to handle older versions
    let roles: {
      role: string;
      adminOption: boolean;
      setOption?: boolean;
    }[];

    try {
      const result = await adapter.executeQuery(
        `SELECT r.rolname AS role, m.admin_option AS "adminOption", m.set_option AS "setOption"
        FROM pg_auth_members m
        JOIN pg_roles r ON r.oid = m.roleid
        JOIN pg_roles u ON u.oid = m.member
        WHERE u.rolname = $1
        ORDER BY r.rolname`,
        [parsed.user],
      );

      roles = (result.rows ?? []).map((row: Record<string, unknown>) => ({
        role: fenceMetadataIdentifier(asString(row["role"]), nonce),
        adminOption: asBoolean(row["adminOption"]),
        setOption: asBoolean(row["setOption"]),
      }));
    } catch (innerErr: unknown) {
      if (getPgSqlState(innerErr) !== "42703") {
        throw innerErr;
      }
      const result = await adapter.executeQuery(
        `SELECT r.rolname AS role, m.admin_option AS "adminOption"
        FROM pg_auth_members m
        JOIN pg_roles r ON r.oid = m.roleid
        JOIN pg_roles u ON u.oid = m.member
        WHERE u.rolname = $1
        ORDER BY r.rolname`,
        [parsed.user],
      );

      roles = (result.rows ?? []).map((row: Record<string, unknown>) => ({
        role: fenceMetadataIdentifier(asString(row["role"]), nonce),
        adminOption: asBoolean(row["adminOption"]),
      }));
    }

    return {
      success: true,
      exists: true,
      user: fenceMetadataIdentifier(parsed.user, nonce),
      roles,
      count: roles.length,
    };
  } catch (err) {
    return formatHandlerErrorResponse(err, { tool: "pg_user_roles" });
  }
}

/**
 * List roles assigned to a user/role
 */
export function createUserRolesTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_user_roles",
    description:
      "List all roles assigned to a user/role, including admin option and SET option (PG 16+).",
    group: "roles",
    inputSchema: UserRolesSchemaBase.partial(),
    outputSchema: UserRolesOutputSchema,
    annotations: readOnly("User Roles"),
    icons: getToolIcons("roles", readOnly("User Roles")),
    handler: (params: unknown, _context: RequestContext) =>
      handleUserRoles(adapter, params),
  };
}

// =============================================================================
// pg_role_set
// =============================================================================

/**
 * Set or reset the active role (SET LOCAL ROLE, transaction-scoped or rolled back on pooled connections)
 */
export function createRoleSetTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_role_set",
    description:
      "Set the active role using SET LOCAL ROLE (transaction-scoped with transactionId, or immediately rolled back on pooled connections), or reset with RESET ROLE.",
    group: "roles",
    inputSchema: RoleSetSchemaBase.partial(),
    outputSchema: RoleSetOutputSchema,
    annotations: adminIdempotent("Set Role"),
    icons: getToolIcons("roles", adminIdempotent("Set Role")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = RoleSetSchema.parse(params);

        if (parsed.reset || parsed.role === undefined) {
          const { previousRole, currentRole } = await runIsolatedRoleSet(
            adapter,
            null,
            parsed.transactionId,
          );
          return {
            success: true,
            currentRole,
            previousRole,
            reset: true,
          };
        }

        if (!validateIdentifier(parsed.role)) {
          return formatHandlerErrorResponse(
            new ValidationError(`Invalid role name: '${parsed.role}'`),
            { tool: "pg_role_set" },
          );
        }

        const exists = await roleExists(adapter, parsed.role);
        if (!exists) {
          const currentResult = await adapter.executeQuery(
            `SELECT current_user AS current_role`,
          );
          const previousRole = asString(
            currentResult.rows?.[0]?.["current_role"],
          );
          return {
            ...formatHandlerErrorResponse(
              new QueryError(`Role '${parsed.role}' does not exist`),
              { tool: "pg_role_set" },
            ),
            previousRole,
          };
        }

        const { previousRole, currentRole } = await runIsolatedRoleSet(
          adapter,
          parsed.role,
          parsed.transactionId,
        );

        return {
          success: true,
          currentRole,
          previousRole,
          reset: false,
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_role_set" });
      }
    },
  };
}
