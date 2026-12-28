/**
 * PostgreSQL Role Management - Revoke & Shared Privilege Helpers
 */

import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { QueryError, ValidationError } from "../../../../types/errors.js";
import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
  ErrorResponse,
} from "../../../../types/index.js";
import { adminIdempotent } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  RoleRevokeSchemaBase,
  RoleRevokeSchema,
  RoleRevokeOutputSchema,
} from "../../schemas/index.js";

/** Validate a SQL identifier to prevent injection (including 63-byte NAMEDATALEN limit) */
export function validateIdentifier(name: string): boolean {
  return (
    /^[a-zA-Z_][a-zA-Z0-9_$]*$/.test(name) &&
    Buffer.byteLength(name, "utf8") <= 63
  );
}

/** Check if a role exists via pg_roles */
export async function roleExists(
  adapter: PostgresAdapter,
  roleName: string,
): Promise<boolean> {
  const result = await adapter.executeQuery(
    `SELECT 1 FROM pg_roles WHERE rolname = $1`,
    [roleName],
  );
  return (result.rows?.length ?? 0) > 0;
}

/** Valid PostgreSQL privilege names */
export const VALID_PRIVILEGES = new Set([
  "SELECT",
  "INSERT",
  "UPDATE",
  "DELETE",
  "TRUNCATE",
  "REFERENCES",
  "TRIGGER",
  "CREATE",
  "CONNECT",
  "TEMPORARY",
  "TEMP",
  "EXECUTE",
  "USAGE",
  "ALL",
  "ALL PRIVILEGES",
]);

/** Validate privilege names against the allowlist */
export function validatePrivileges(
  privileges: readonly string[],
): { valid: true } | { valid: false; invalid: string[] } {
  const invalid = privileges.filter(
    (p) => !VALID_PRIVILEGES.has(p.toUpperCase()),
  );
  if (invalid.length > 0) {
    return { valid: false, invalid };
  }
  return { valid: true };
}

const SCHEMA_TARGET_PREFIXES: Record<string, string> = {
  "ALL TABLES IN SCHEMA": "ALL TABLES IN SCHEMA",
  "ALL SEQUENCES IN SCHEMA": "ALL SEQUENCES IN SCHEMA",
  SCHEMA: "SCHEMA",
};

async function checkObjectTargetExists(
  adapter: PostgresAdapter,
  objType: "TABLE" | "SEQUENCE" | "FUNCTION",
  schema: string,
  table: string,
  tool: string,
): Promise<{ ok: true; target: string } | { ok: false; error: ErrorResponse }> {
  if (objType === "SEQUENCE") {
    const seqCheck = await adapter.executeQuery(
      `SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind = 'S'`,
      [schema, table],
    );
    if ((seqCheck.rows?.length ?? 0) === 0) {
      return {
        ok: false,
        error: formatHandlerErrorResponse(
          new QueryError(`Sequence '${schema}.${table}' does not exist`),
          { tool },
        ),
      };
    }
    return { ok: true, target: `SEQUENCE "${schema}"."${table}"` };
  }
  if (objType === "FUNCTION") {
    const fnCheck = await adapter.executeQuery(
      `SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 AND p.proname = $2`,
      [schema, table],
    );
    if ((fnCheck.rows?.length ?? 0) === 0) {
      return {
        ok: false,
        error: formatHandlerErrorResponse(
          new QueryError(`Function '${schema}.${table}' does not exist`),
          { tool },
        ),
      };
    }
    return { ok: true, target: `FUNCTION "${schema}"."${table}"` };
  }
  const tableCheck = await adapter.executeQuery(
    `SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p', 'v', 'm', 'f')`,
    [schema, table],
  );
  if ((tableCheck.rows?.length ?? 0) === 0) {
    return {
      ok: false,
      error: formatHandlerErrorResponse(
        new QueryError(`Table '${schema}.${table}' does not exist`),
        { tool },
      ),
    };
  }
  return { ok: true, target: `TABLE "${schema}"."${table}"` };
}

/** Resolve and validate a GRANT/REVOKE target clause */
export async function resolvePrivilegeTarget(
  adapter: PostgresAdapter,
  options: {
    schema: string;
    table: string | undefined;
    objectType: string | undefined;
    allowStarTable: boolean;
    missingTargetMessage: string;
    tool: string;
  },
): Promise<{ ok: true; target: string } | { ok: false; error: ErrorResponse }> {
  const { schema, table, objectType, allowStarTable, tool } = options;
  const objType = (objectType ?? "TABLE").toUpperCase();
  const effectiveType =
    allowStarTable && table === "*" && objType === "TABLE"
      ? "ALL TABLES IN SCHEMA"
      : objType;

  const schemaPrefix = SCHEMA_TARGET_PREFIXES[effectiveType];
  if (schemaPrefix !== undefined) {
    if (!validateIdentifier(schema)) {
      return {
        ok: false,
        error: formatHandlerErrorResponse(
          new ValidationError(`Invalid schema name: '${schema}'`),
          { tool },
        ),
      };
    }
    return { ok: true, target: `${schemaPrefix} "${schema}"` };
  }

  if (
    objType !== "TABLE" &&
    objType !== "SEQUENCE" &&
    objType !== "FUNCTION"
  ) {
    return {
      ok: false,
      error: formatHandlerErrorResponse(
        new ValidationError(
          `Unsupported objectType '${objType}'. Expected TABLE, SCHEMA, SEQUENCE, FUNCTION, ALL TABLES IN SCHEMA, or ALL SEQUENCES IN SCHEMA.`,
        ),
        { tool },
      ),
    };
  }
  if (table === undefined || table === "") {
    return {
      ok: false,
      error: formatHandlerErrorResponse(
        new ValidationError(options.missingTargetMessage),
        { tool },
      ),
    };
  }
  if (!validateIdentifier(table)) {
    return {
      ok: false,
      error: formatHandlerErrorResponse(
        new ValidationError(`Invalid ${objType.toLowerCase()} name: '${table}'`),
        { tool },
      ),
    };
  }
  if (!validateIdentifier(schema)) {
    return {
      ok: false,
      error: formatHandlerErrorResponse(
        new ValidationError(`Invalid schema name: '${schema}'`),
        { tool },
      ),
    };
  }
  return checkObjectTargetExists(adapter, objType, schema, table, tool);
}

async function revokeObjectPrivileges(
  adapter: PostgresAdapter,
  role: string,
  privileges: readonly string[],
  schema: string,
  table: string | undefined,
  objectType: string | undefined,
): Promise<Record<string, unknown> | ErrorResponse> {
  const privCheck = validatePrivileges(privileges);
  if (!privCheck.valid) {
    return formatHandlerErrorResponse(
      new ValidationError(`Invalid privilege(s): ${privCheck.invalid.join(", ")}`),
      { tool: "pg_role_revoke" },
    );
  }
  const privList = privileges.map((p) => p.toUpperCase()).join(", ");
  const resolved = await resolvePrivilegeTarget(adapter, {
    schema,
    table,
    objectType,
    allowStarTable: false,
    missingTargetMessage:
      "Either 'table' or 'objectType' is required for privilege revocation",
    tool: "pg_role_revoke",
  });
  if (!resolved.ok) {
    return resolved.error;
  }
  await adapter.executeQuery(
    `REVOKE ${privList} ON ${resolved.target} FROM "${role}"`,
  );
  return {
    success: true,
    role,
    privileges,
    target: resolved.target,
  };
}

async function revokeRoleMembership(
  adapter: PostgresAdapter,
  role: string,
  user: string,
): Promise<Record<string, unknown> | ErrorResponse> {
  if (!validateIdentifier(user)) {
    return formatHandlerErrorResponse(
      new ValidationError(`Invalid user name: '${user}'`),
      { tool: "pg_role_revoke" },
    );
  }
  const userExistsVal = await roleExists(adapter, user);
  if (!userExistsVal) {
    return {
      ...formatHandlerErrorResponse(
        new QueryError(`User/role '${user}' does not exist`),
        { tool: "pg_role_revoke" },
      ),
      exists: false,
      user,
    };
  }
  const memberCheck = await adapter.executeQuery(
    `SELECT 1
      FROM pg_auth_members m
      JOIN pg_roles r ON r.oid = m.roleid
      JOIN pg_roles u ON u.oid = m.member
      WHERE r.rolname = $1 AND u.rolname = $2`,
    [role, user],
  );
  if ((memberCheck.rows?.length ?? 0) === 0) {
    return {
      ...formatHandlerErrorResponse(
        new QueryError(`Role '${role}' is not currently assigned to '${user}'`),
        { tool: "pg_role_revoke" },
      ),
      role,
      user,
    };
  }
  await adapter.executeQuery(`REVOKE "${role}" FROM "${user}"`);
  return {
    success: true,
    role,
    user,
  };
}

async function handleRoleRevoke(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown> | ErrorResponse> {
  try {
    const parsed = RoleRevokeSchema.parse(params);

    if (!validateIdentifier(parsed.role)) {
      return formatHandlerErrorResponse(
        new ValidationError(`Invalid role name: '${parsed.role}'`),
        { tool: "pg_role_revoke" },
      );
    }

    const roleExistsVal = await roleExists(adapter, parsed.role);
    if (!roleExistsVal) {
      return {
        ...formatHandlerErrorResponse(
          new QueryError(`Role '${parsed.role}' does not exist`),
          { tool: "pg_role_revoke" },
        ),
        exists: false,
        role: parsed.role,
      };
    }

    if (parsed.privileges !== undefined && parsed.privileges.length > 0) {
      return await revokeObjectPrivileges(
        adapter,
        parsed.role,
        parsed.privileges,
        parsed.schema !== undefined && parsed.schema.trim() !== ""
          ? parsed.schema
          : "public",
        parsed.table,
        parsed.objectType,
      );
    }
    if (parsed.user !== undefined && parsed.user !== "") {
      return await revokeRoleMembership(adapter, parsed.role, parsed.user);
    }
    return formatHandlerErrorResponse(
      new ValidationError(
        "Either 'user' (for membership revocation) or 'privileges' (for object privilege revocation) is required",
      ),
      { tool: "pg_role_revoke" },
    );
  } catch (err) {
    return formatHandlerErrorResponse(err, { tool: "pg_role_revoke" });
  }
}

/**
 * Revoke role membership or privileges from a user/role
 */
export function createRoleRevokeTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_role_revoke",
    description:
      "Revoke role membership from a user, or revoke specific privileges on objects from a role. For membership: provide role + user. For privileges: provide role + privileges + table/schema.",
    group: "roles",
    inputSchema: RoleRevokeSchemaBase.partial(),
    outputSchema: RoleRevokeOutputSchema,
    annotations: adminIdempotent("Revoke Role/Privileges"),
    icons: getToolIcons("roles", adminIdempotent("Revoke Role/Privileges")),
    handler: (params: unknown, _context: RequestContext) =>
      handleRoleRevoke(adapter, params),
  };
}
