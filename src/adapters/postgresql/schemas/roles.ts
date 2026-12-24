/**
 * postgres-mcp - Role Management Tool Schemas
 *
 * Input validation schemas for role management tools.
 * 12 tools: list, create, drop, attributes, grants, grant, assign,
 * revoke, user_roles, set, rls_enable, rls_policies.
 */

import { z } from "zod";
import { isRecord } from "../../../utils/type-guards.js";
import { coerceStrictNumber } from "../../../utils/query-helpers.js";

// Helper to handle undefined params (allows tools to be called without {})
const defaultToEmpty = (val: unknown): unknown => val ?? {};

// =============================================================================
// Input Schemas (Split Schema pattern: Base for MCP, Preprocessed for handler)
// =============================================================================

/**
 * pg_role_list — list all roles with optional pattern filter
 */
export const RoleListSchemaBase = z.object({
  pattern: z
    .string()
    .optional()
    .describe("Filter roles by name pattern (SQL LIKE syntax, e.g. 'admin%')"),
  includeSystem: z
    .boolean()
    .optional()
    .describe("Include system roles (pg_* prefixed, default: false)"),
  limit: z
    .unknown()
    .optional()
    .describe("Maximum number of roles to return (default: 50)"),
});

export const RoleListSchema = z.preprocess(
  defaultToEmpty,
  RoleListSchemaBase.extend({
    limit: z.preprocess(
      coerceStrictNumber,
      z
        .number()
        .int()
        .min(1, { error: "limit must be an integer between 1 and 1000" })
        .max(1000, { error: "limit must be an integer between 1 and 1000" })
        .optional(),
    ),
  }),
);

/**
 * pg_role_create — create a new role with optional attributes
 */
export const RoleCreateSchemaBase = z.object({
  name: z.string().describe("Name for the new role"),
  ifNotExists: z
    .boolean()
    .optional()
    .describe("Skip without error if role already exists (default: true)"),
  login: z
    .boolean()
    .optional()
    .describe("Allow role to log in (default: false)"),
  password: z.string().optional().describe("Password for login roles"),
  superuser: z
    .boolean()
    .optional()
    .describe("Grant superuser privilege (default: false)"),
  createdb: z
    .boolean()
    .optional()
    .describe("Allow creating databases (default: false)"),
  createrole: z
    .boolean()
    .optional()
    .describe("Allow creating other roles (default: false)"),
  replication: z
    .boolean()
    .optional()
    .describe("Allow replication connections (default: false)"),
  bypassrls: z
    .boolean()
    .optional()
    .describe("Bypass row-level security (default: false)"),
  connectionLimit: z
    .number()
    .optional()
    .describe("Maximum concurrent connections (-1 = unlimited)"),
  validUntil: z
    .string()
    .optional()
    .describe("Password expiration timestamp (ISO 8601)"),
  inRoles: z
    .array(z.string())
    .optional()
    .describe("Roles to grant membership in upon creation"),
});

export const RoleCreateSchema = RoleCreateSchemaBase.extend({
  connectionLimit: z.number().int().min(-1).max(100_000).optional(),
});

/**
 * pg_role_drop — drop a role
 */
export const RoleDropSchemaBase = z.object({
  name: z.string().describe("Name of the role to drop"),
  ifExists: z
    .boolean()
    .optional()
    .describe("Skip without error if role does not exist (default: true)"),
});

export const RoleDropSchema = RoleDropSchemaBase;

/**
 * pg_role_attributes — get detailed role attributes
 */
export const RoleAttributesSchemaBase = z.object({
  role: z.string().describe("Role name to inspect"),
});

export const RoleAttributesSchema = RoleAttributesSchemaBase;

/**
 * pg_role_grants — show privileges granted to a role
 */
export const RoleGrantsSchemaBase = z.object({
  role: z.string().describe("Role name to inspect"),
  includeTableGrants: z
    .boolean()
    .optional()
    .describe("Include object-level (table/schema) grants (default: true)"),
});

export const RoleGrantsSchema = RoleGrantsSchemaBase;

/**
 * pg_role_grant — grant privileges on objects to a role
 */
export const RoleGrantSchemaBase = z.object({
  role: z.string().describe("Role to grant privileges to"),
  privileges: z
    .array(z.string())
    .describe(
      "Privileges to grant (SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, CREATE, CONNECT, TEMPORARY, EXECUTE, USAGE, ALL PRIVILEGES)",
    ),
  schema: z
    .string()
    .optional()
    .describe("Schema containing the target object (default: 'public')"),
  table: z
    .string()
    .optional()
    .describe(
      "Table name or '*' for all tables in schema. Omit for schema-level grants.",
    ),
  tableName: z.string().optional().describe("Alias for table"),
  objectType: z
    .string()
    .optional()
    .describe(
      "Object type: 'TABLE' (default), 'SCHEMA', 'SEQUENCE', 'FUNCTION', 'ALL TABLES IN SCHEMA', 'ALL SEQUENCES IN SCHEMA'",
    ),
  withGrantOption: z
    .boolean()
    .optional()
    .describe("Allow grantee to re-grant the privilege (default: false)"),
});

export const RoleGrantSchema = z.preprocess((val: unknown) => {
  if (!isRecord(val)) return val;
  return {
    ...val,
    table: val["table"] ?? val["tableName"],
  };
}, RoleGrantSchemaBase);

/**
 * pg_role_assign — grant role membership to another role/user
 */
export const RoleAssignSchemaBase = z.object({
  role: z.string().describe("Role to grant (the membership)"),
  user: z.string().optional().describe("User/role that receives the membership"),
  member: z.string().optional().describe("Alias for user"),
  withAdminOption: z
    .boolean()
    .optional()
    .describe(
      "Allow the user to grant/revoke this role to/from others (default: false)",
    ),
  withSet: z
    .boolean()
    .optional()
    .describe(
      "Allow the user to SET ROLE to this role (PG 16+, default: true)",
    ),
});

export const RoleAssignSchema = z.preprocess((val: unknown) => {
  if (!isRecord(val)) return val;
  return {
    ...val,
    user: val["user"] ?? val["member"],
  };
}, RoleAssignSchemaBase.extend({ user: z.string().describe("User/role that receives the membership") }));

/**
 * pg_role_revoke — revoke role or privileges from a user/role
 */
export const RoleRevokeSchemaBase = z.object({
  role: z
    .string()
    .describe(
      "Role to revoke membership of, OR role to revoke privileges from (when privileges are specified)",
    ),
  user: z
    .string()
    .optional()
    .describe(
      "User/role to revoke from (for membership revocation). Required when revoking role membership.",
    ),
  member: z.string().optional().describe("Alias for user"),
  privileges: z
    .array(z.string())
    .optional()
    .describe(
      "Privileges to revoke (when revoking object privileges instead of membership)",
    ),
  schema: z
    .string()
    .optional()
    .describe("Schema containing the target object (default: 'public')"),
  table: z
    .string()
    .optional()
    .describe("Table name for object-level privilege revocation"),
  tableName: z.string().optional().describe("Alias for table"),
  objectType: z
    .string()
    .optional()
    .describe(
      "Object type for privilege revocation: 'TABLE' (default), 'SCHEMA', 'SEQUENCE', 'FUNCTION', 'ALL TABLES IN SCHEMA', 'ALL SEQUENCES IN SCHEMA'",
    ),
});

export const RoleRevokeSchema = z.preprocess((val: unknown) => {
  if (!isRecord(val)) return val;
  return {
    ...val,
    user: val["user"] ?? val["member"],
    table: val["table"] ?? val["tableName"],
  };
}, RoleRevokeSchemaBase);

/**
 * pg_user_roles — list roles assigned to a user/role
 */
export const UserRolesSchemaBase = z.object({
  user: z.string().optional().describe("User/role name to inspect"),
  role: z.string().optional().describe("Alias for user"),
});

export const UserRolesSchema = z.preprocess((val: unknown) => {
  if (!isRecord(val)) return val;
  return {
    ...val,
    user: val["user"] ?? val["role"],
  };
}, UserRolesSchemaBase.extend({ user: z.string().describe("User/role name to inspect") }));

/**
 * pg_role_set — set session's active role
 */
export const RoleSetSchemaBase = z.object({
  role: z
    .string()
    .optional()
    .describe("Role to switch to. Omit (or use reset: true) to reset."),
  reset: z
    .boolean()
    .optional()
    .describe("Reset to the original session role (default: false)"),
  transactionId: z
    .string()
    .optional()
    .describe(
      "Optional transaction ID from pg_transaction_begin to scope SET LOCAL ROLE within that transaction",
    ),
});

export const RoleSetSchema = z.preprocess(defaultToEmpty, RoleSetSchemaBase);

/**
 * pg_role_rls_enable — enable/disable row-level security on a table
 */
export const RoleRlsEnableSchemaBase = z.object({
  table: z.string().describe("Table name to enable/disable RLS on"),
  schema: z.string().optional().describe("Schema name (default: 'public')"),
  enable: z
    .boolean()
    .optional()
    .describe("Enable (true) or disable (false) RLS (default: true)"),
  force: z
    .boolean()
    .optional()
    .describe(
      "When true, RLS applies even to the table owner (FORCE ROW LEVEL SECURITY). Default: false.",
    ),
});

export const RoleRlsEnableSchema = RoleRlsEnableSchemaBase;

/**
 * pg_role_rls_policies — list RLS policies on a table
 */
export const RoleRlsPoliciesSchemaBase = z.object({
  table: z
    .string()
    .optional()
    .describe("Table name to list policies for. Omit for all tables."),
  schema: z.string().optional().describe("Schema name (default: 'public')"),
});

export const RoleRlsPoliciesSchema = z.preprocess(
  defaultToEmpty,
  RoleRlsPoliciesSchemaBase,
);

export * from "./roles-output.js";
